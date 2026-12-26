/** デスクトップ映像ヘルパー。
 * X11 の画面を XDamage で更新があったときだけ取り込み、H.264 にして stdout へ流す。
 * stdout: [u32 長さ][メッセージ] の列 / stdin: 8 バイト固定の制御レコード（いずれもビッグエンディアン）。
 * 単一スレッドの poll ループで、前のデータを書き終え、ack の枠が空いてから最新の画面を取り込む。
 * このため古いフレームの待ち行列はできない。
 */
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ipc.h>
#include <sys/shm.h>
#include <time.h>
#include <unistd.h>

#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/XShm.h>
#include <X11/extensions/Xdamage.h>
#include <X11/extensions/Xfixes.h>
#include <libavutil/log.h>

#include "encoder.h"
#include "flow.h"
#include "rate.h"

enum { MSG_CONFIG = 1, MSG_FRAME = 2, MSG_CURSOR = 3 };
enum { CTL_ACK = 1, CTL_KEYFRAME = 2, CTL_PAUSE = 3 };

/* 静止後の仕上げ。QUIET ms 変化がなければ、同じ画面を最大 REFINE_MAX 回送って文字を鮮明にする。 */
#define QUIET 120
#define REFINE_MAX 10
#define REFINE_INTERVAL 33
#define MIN_BITRATE 800000.0
/* 更新が途切れたあと一度だけ取り直すまでの時間。通知が実際の描画より先に届いた場合の取りこぼしを防ぐ。 */
#define VERIFY 40

static volatile sig_atomic_t stop_signal;
static int x_error;

#ifdef __SANITIZE_ADDRESS__
#define FINISH exit   /* 漏れの検査を通す */
#else
#define FINISH _exit  /* ドライバーの終了処理に巻き込まれない */
#endif

/* 1 回に別々に取り込む矩形の数。これより細かく分かれていたら、全体を囲む 1 つにまとめる。 */
#define MAX_BOXES 8

typedef struct {
  XImage *image;                  /* 取り込み先。矩形の大きさに合わせて使い回す */
  XShmSegmentInfo shm;
  bool attached;
  uint8_t *screen;                /* 手元に持つ最新の画面。変わった所だけを書き換える */
  int stride, width, height;      /* 偶数に切り詰めた範囲 */
  bool whole;                     /* 次は全体を取り込む */
  Box last[MAX_BOXES];            /* 直前に取り込んだ範囲（取り直し用） */
  int last_n;
} Capture;

typedef struct {
  EncoderConfig cfg;
  const char *display_name;
  bool probe, stats;
  Display *display;
  Window root;
  int shm_event;
  int damage_event, fixes_event;
  Damage damage;
  XserverRegion region;
  Capture capture;
  Encoder *encoder;
  Flow flow;
  Rate rate;
  uint8_t *out;
  size_t out_size, out_used, out_done;
  size_t frame_size;              /* 書き出し中のフレーム（書き終えた時刻を送信時刻にする） */
  uint8_t in[8];
  size_t in_used;
  uint32_t seq;
  bool dirty, geometry, cursor, key, config, paused;
  bool key_asked;                 /* クライアントが求めたキーフレーム（自分の都合の key と違い、枠を待たせすぎない） */
  double dirty_at, next_capture, changed_at, refine_at, key_at;
  double busy_until;              /* 自分の処理が終わった時刻。処理時間を回線の遅れに数えない */
  bool eof;
  double verify_at;               /* 0 = 予定なし */
  int refine, small, failures;
  uint64_t cursor_hash;
  /* --stats */
  double sum_grab, sum_compare, sum_load, sum_encode, sum_total, max_total;
  unsigned captures, same, missed, refined, frames, keys;
  uint64_t bytes;
} App;

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (double)t.tv_sec * 1e3 + (double)t.tv_nsec / 1e6;
}

static void on_signal(int sig) {
  stop_signal = sig;
  alarm(2); /* ドライバー内で止まっていても必ず終わる */
}

static int on_x_error(Display *d, XErrorEvent *e) { (void)d; x_error = e->error_code; return 0; }

static int on_x_io_error(Display *d) {
  (void)d;
  static const char text[] = "X サーバーとの接続が切れました\n";
  if (write(STDERR_FILENO, text, sizeof text - 1) < 0) { /* 終了するだけ */ }
  _exit(3);
}

__attribute__((format(printf, 1, 2)))
static void complain(const char *format, ...) {
  va_list args;
  va_start(args, format);
  vfprintf(stderr, format, args);
  va_end(args);
  fputc('\n', stderr);
}

static void put32(uint8_t *p, uint32_t v) { p[0] = (uint8_t)(v >> 24); p[1] = (uint8_t)(v >> 16); p[2] = (uint8_t)(v >> 8); p[3] = (uint8_t)v; }
static void put16(uint8_t *p, unsigned v) { p[0] = (uint8_t)(v >> 8); p[1] = (uint8_t)v; }

/* ---- 出力 ---- */

/* 長さを付けて n バイト分を確保する。書き込み先を返す。 */
static uint8_t *reserve(App *a, size_t n) {
  size_t need = a->out_used + 4 + n;
  if (need > a->out_size) {
    size_t size = need + need / 2;
    uint8_t *p = realloc(a->out, size);
    if (!p) return NULL;
    a->out = p;
    a->out_size = size;
  }
  uint8_t *p = a->out + a->out_used;
  put32(p, (uint32_t)n);
  a->out_used = need;
  return p + 4;
}

/* 書けるだけ書く。途中で止まっても続きから再開するので区切りは壊れない。 */
static bool flush_out(App *a) {
  while (a->out_done < a->out_used) {
    ssize_t n = write(STDOUT_FILENO, a->out + a->out_done, a->out_used - a->out_done);
    if (n < 0) {
      if (errno == EINTR) { if (stop_signal) return true; continue; }
      return errno == EAGAIN || errno == EWOULDBLOCK;
    }
    a->out_done += (size_t)n;
  }
  if (a->out_used && a->frame_size) { flow_sent(&a->flow, a->seq, a->frame_size, now_ms()); a->frame_size = 0; }
  a->out_used = a->out_done = 0;
  return true;
}

static bool queue_config(App *a) {
  char json[256];
  int n = snprintf(json, sizeof json, "{\"codec\":\"%s\",\"width\":%d,\"height\":%d,\"sourceWidth\":%d,\"sourceHeight\":%d,\"encoder\":\"%s\"}",
    encoder_codec(a->encoder), encoder_width(a->encoder), encoder_height(a->encoder), a->cfg.src_w, a->cfg.src_h, encoder_name(a->encoder));
  uint8_t *p = reserve(a, (size_t)n + 1);
  if (!p) return false;
  p[0] = MSG_CONFIG;
  memcpy(p + 1, json, (size_t)n);
  return true;
}

static bool queue_cursor(App *a) {
  XFixesCursorImage *c = XFixesGetCursorImage(a->display);
  if (!c) return true;
  size_t count = (size_t)c->width * c->height;
  uint64_t hash = 1469598103934665603u ^ ((uint64_t)c->width << 48 | (uint64_t)c->height << 32 | (uint64_t)c->xhot << 16 | c->yhot);
  bool visible = false;
  for (size_t i = 0; i < count; i++) {
    uint32_t v = (uint32_t)c->pixels[i];
    hash = (hash ^ v) * 1099511628211u;
    visible |= v >> 24 != 0;
  }
  bool ok = true;
  if (!visible) hash = 1;
  if (hash != a->cursor_hash) {
    if (!visible) count = 0;
    uint8_t *p = reserve(a, 9 + count * 4);
    if ((ok = p != NULL)) {
      a->cursor_hash = hash;
      p[0] = MSG_CURSOR;
      put16(p + 1, visible ? c->xhot : 0);
      put16(p + 3, visible ? c->yhot : 0);
      put16(p + 5, visible ? c->width : 0);
      put16(p + 7, visible ? c->height : 0);
      p += 9;
      for (size_t i = 0; i < count; i++, p += 4) {
        uint32_t v = (uint32_t)c->pixels[i], alpha = v >> 24;
        for (int k = 0; k < 3; k++) {
          uint32_t part = v >> (16 - 8 * k) & 255;
          part = alpha ? (part * 255 + alpha / 2) / alpha : 0;
          p[k] = (uint8_t)(part > 255 ? 255 : part);
        }
        p[3] = (uint8_t)alpha;
      }
    }
  }
  XFree(c);
  return ok;
}

/* ---- 取り込み ---- */

static void capture_free(App *a) {
  Capture *c = &a->capture;
  if (c->attached) { XShmDetach(a->display, &c->shm); XSync(a->display, False); }
  if (c->image) {
    if (c->shm.shmaddr) { shmdt(c->shm.shmaddr); c->image->data = NULL; }
    XDestroyImage(c->image);
  }
  free(c->screen);
  memset(c, 0, sizeof *c);
  c->whole = true;
}

static bool image_ok(const XImage *i) {
  return i && i->bits_per_pixel == 32 && i->byte_order == LSBFirst && i->red_mask == 0xff0000 && i->green_mask == 0xff00 && i->blue_mask == 0xff;
}

/* MIT-SHM の取り込み先を用意する。使えなければ false（XGetImage に切り替える）。 */
static bool shm_image(App *a, Visual *visual, unsigned depth) {
  XShmSegmentInfo *shm = &a->capture.shm;
  XImage *image = XShmCreateImage(a->display, visual, depth, ZPixmap, NULL, shm, (unsigned)a->cfg.src_w, (unsigned)a->cfg.src_h);
  if (!image) return false;
  shm->shmid = shmget(IPC_PRIVATE, (size_t)image->bytes_per_line * image->height, IPC_CREAT | 0600);
  void *address = shm->shmid < 0 ? (void *)-1 : shmat(shm->shmid, NULL, 0);
  bool ok = address != (void *)-1;
  if (ok) {
    shm->shmaddr = image->data = address;
    shm->readOnly = False;
    x_error = 0;
    ok = XShmAttach(a->display, shm);
    XSync(a->display, False);
    ok = ok && !x_error;
  }
  if (shm->shmid >= 0) shmctl(shm->shmid, IPC_RMID, NULL); /* 異常終了しても残らない */
  if (!ok) {
    if (shm->shmaddr) shmdt(shm->shmaddr);
    image->data = NULL;
    XDestroyImage(image);
    memset(shm, 0, sizeof *shm);
    return false;
  }
  a->capture.image = image;
  a->capture.attached = true;
  return true;
}

static bool capture_open(App *a) {
  capture_free(a);
  XWindowAttributes w;
  if (!XGetWindowAttributes(a->display, a->root, &w)) return false;
  a->cfg.src_w = w.width;
  a->cfg.src_h = w.height;
  if (a->shm_event >= 0 && !shm_image(a, w.visual, (unsigned)w.depth)) a->shm_event = -1;
  if (a->shm_event < 0) {
    XImage *image = XCreateImage(a->display, w.visual, (unsigned)w.depth, ZPixmap, 0, NULL, (unsigned)w.width, (unsigned)w.height, 32, 0);
    if (image && !(image->data = malloc((size_t)image->bytes_per_line * image->height))) { XDestroyImage(image); image = NULL; }
    if (!image) return false;
    a->capture.image = image;
  }
  if (!image_ok(a->capture.image)) { complain("この画面の色形式には対応していません（32bpp の TrueColor が必要です）"); return false; }
  Capture *c = &a->capture;
  c->width = w.width & ~1;
  c->height = w.height & ~1;
  c->stride = c->width * 4;
  c->screen = calloc(1, (size_t)c->stride * c->height);
  if (!c->screen) return false;
  return true;
}

/* 矩形を取り込み先の先頭に詰めて取り込む。 */
static bool grab(App *a, Box box) {
  XImage *image = a->capture.image;
  image->width = box.w;
  image->height = box.h;
  image->bytes_per_line = box.w * 4;
  x_error = 0;
  bool ok = a->shm_event >= 0
    ? XShmGetImage(a->display, a->root, image, box.x, box.y, AllPlanes)
    : XGetSubImage(a->display, a->root, box.x, box.y, (unsigned)box.w, (unsigned)box.h, AllPlanes, ZPixmap, image, 0, 0) != NULL;
  return ok && !x_error;
}

/* 左上を 16 の倍数に揃え、画面からはみ出した分を切る。 */
static Box snap(const Capture *c, int x, int y, int w, int h) {
  int right = x + w < c->width ? x + w : c->width, bottom = y + h < c->height ? y + h : c->height;
  x = x < 0 ? 0 : x & ~15;
  y = y < 0 ? 0 : y & ~15;
  /* 右端と下端も揃え、ブロックの一部だけを比べないようにする。 */
  right = (right + 15) & ~15;
  bottom = (bottom + 15) & ~15;
  if (right > c->width) right = c->width;
  if (bottom > c->height) bottom = c->height;
  return (Box){ x, y, right - x, bottom - y };
}

/* 変わった範囲を求めて通知を解除する。取り込み中の更新は次の通知として必ず届く。 */
static int damaged(App *a, bool again, Box *boxes) {
  Capture *c = &a->capture;
  int n = 0, count = 0;
  XRectangle bounds;
  XDamageSubtract(a->display, a->damage, None, a->region);
  if (c->whole) { boxes[0] = (Box){ 0, 0, c->width, c->height }; return 1; }
  XRectangle *rects = XFixesFetchRegionAndBounds(a->display, a->region, &count, &bounds);
  if (count > MAX_BOXES) { rects[0] = bounds; count = 1; }
  for (int i = 0; rects && i < count; i++) {
    Box box = snap(c, rects[i].x, rects[i].y, rects[i].width, rects[i].height);
    if (box.w > 0 && box.h > 0) boxes[n++] = box;
  }
  if (rects) XFree(rects);
  for (int i = 0; again && i < c->last_n; i++) {
    if (n < MAX_BOXES) { boxes[n++] = c->last[i]; continue; }
    boxes[0] = (Box){ 0, 0, c->width, c->height };
    return 1;
  }
  return n;
}

/* ---- 符号化 ---- */

static bool open_encoder(App *a, int skip) {
  char error[1024];
  double factor = a->flow.factor > 0 ? a->flow.factor : 1;
  encoder_close(&a->encoder);
  a->encoder = encoder_open(&a->cfg, skip, error, sizeof error);
  if (!a->encoder) { complain("H.264 エンコーダーを開けません: %s", error); return false; }
  /* 試し符号化の続きにならないよう、最初の実フレームは必ずキーフレームにする。 */
  if (factor < 1 && encoder_set_rate(a->encoder, factor) < 0) return false;
  a->key = a->config = true;
  if (!rate_init(&a->rate, a->cfg.src_w & ~1, a->cfg.src_h & ~1, a->cfg.quality, now_ms())) return false;
  a->flow.hold = a->flow.hold_min = encoder_takes_qp(a->encoder) ? 1000 : 3000;
  a->flow.min_factor = fmin(1, MIN_BITRATE / (encoder_bitrate(a->encoder) / factor));
  return true;
}

static bool read_control(App *a);
/* 処理の合間にも ack を受け取る。まとめて後で読むと、自分の処理時間が往復時間に混ざる。 */
static void pump(App *a) { if (!a->eof && !read_control(a)) a->eof = true; }

/* 取り込み済みの画面を符号化して送信待ちに積む。 */
static bool queue_frame(App *a, bool refine, double captured) {
  const uint8_t *data;
  size_t size;
  bool is_key, key = a->key;
  int qp = rate_pick(&a->rate, key, refine, encoder_bitrate(a->encoder), a->flow.factor, now_ms());
  if (encoder_encode(a->encoder, key, qp, &data, &size, &is_key) < 0) return false;
  rate_done(&a->rate, is_key, qp, size);
  if (is_key && a->config) {
    if (!queue_config(a)) return false;
    a->config = false;
  }
  uint8_t *p = reserve(a, 10 + size);
  if (!p) return false;
  p[0] = MSG_FRAME;
  p[1] = is_key ? 1 : 0;
  put32(p + 2, ++a->seq);
  put32(p + 6, (uint32_t)(uint64_t)captured);
  memcpy(p + 10, data, size);
  a->frame_size = size + 14;
  if (is_key) { a->key = a->key_asked = false; a->keys++; }
  pump(a);
  a->frames++;
  a->bytes += size;
  if (a->stats) complain("frame seq=%u key=%d size=%zu qp=%d refine=%d window=%d inflight=%d rate=%.0f", a->seq, is_key, size, encoder_takes_qp(a->encoder) ? qp : -1, refine, flow_window(&a->flow), a->flow.in_flight, encoder_bitrate(a->encoder));
  return true;
}

/* 符号化に失敗したら同じ種類を一度開き直し、それでも駄目なら次の候補へ移る。 */
static bool recover(App *a) {
  a->dirty = true;
  a->refine = 0;
  if (++a->failures > 4) { complain("画面を符号化できません"); return false; }
  int index = encoder_index(a->encoder);
  return open_encoder(a, a->failures == 1 ? index : index + 1);
}

/* 送る前の画面の取り込み。続行できないときだけ false。 */
static bool step_capture(App *a) {
  double start = now_ms();
  /* 送信枠を待っていた時間は、回線が追いついていない目安になる。 */
  double due = a->dirty ? fmax(fmax(a->next_capture, a->dirty_at), a->busy_until) : start;
  if (a->geometry) {
    a->geometry = false;
    XWindowAttributes w;
    if (!XGetWindowAttributes(a->display, a->root, &w)) return false;
    if (w.width != a->cfg.src_w || w.height != a->cfg.src_h) {
      if (!capture_open(a) || !open_encoder(a, 0)) return false;
      a->failures = 0;
      start = now_ms();
    }
  }
  a->next_capture = fmax(a->next_capture + a->cfg.interval, start + a->cfg.interval * 0.8);
  bool verify = !a->dirty && !a->key && !a->config;
  a->verify_at = verify ? 0 : start + VERIFY;
  a->dirty = false;
  Capture *c = &a->capture;
  Box boxes[MAX_BOXES], updated = { 0, 0, 0, 0 };
  int n = damaged(a, verify, boxes), changed = 0;
  double grabbing = 0;
  for (int i = 0; i < n; i++) {
    double before = now_ms();
    if (!grab(a, boxes[i])) {
      /* 解像度の切り替え中は大きさが合わず失敗する。少し待って取り直す。 */
      if (++a->failures > 40) { complain("画面を取り込めません (X error %d)", x_error); return false; }
      a->dirty = a->geometry = c->whole = true;
      a->next_capture = start + 50;
      return true;
    }
    grabbing += now_ms() - before;
    changed += rate_update(&a->rate, c->screen, c->stride, (const uint8_t *)c->image->data, c->image->bytes_per_line, boxes[i], &updated);
    pump(a);
  }
  if (c->whole) { rate_invalidate(&a->rate); updated = boxes[0]; changed = 1; }
  c->whole = false;
  if (!verify) { memcpy(c->last, boxes, sizeof boxes[0] * (size_t)n); c->last_n = n; }
  a->captures++;
  /* 描き直されただけで絵が同じなら送らない。 */
  if (!changed && !a->key) { a->same++; a->busy_until = now_ms(); return true; }
  if (verify) a->missed++;
  double compared = now_ms();
  if (encoder_load(a->encoder, c->screen, c->stride, &updated) < 0) return recover(a);
  pump(a);
  double loaded = now_ms();
  a->refine = 0;
  if (!queue_frame(a, false, start)) return recover(a);
  a->failures = 0;
  double done = now_ms();
  flow_late(&a->flow, fmin(fmax(start - due - 2, 0), a->cfg.interval * 2));
  a->sum_grab += grabbing;
  a->sum_compare += compared - start - grabbing;
  a->sum_load += loaded - compared;
  a->sum_encode += done - loaded;
  a->sum_total += done - start;
  a->max_total = fmax(a->max_total, done - start);
  a->changed_at = a->busy_until = done;
  a->refine = !encoder_takes_qp(a->encoder) || rate_coarse(&a->rate) ? REFINE_MAX : 0;
  a->small = 0;
  a->refine_at = done + QUIET;
  return true;
}

static bool step_refine(App *a) {
  double start = now_ms();
  if (!queue_frame(a, true, start)) return recover(a);
  a->busy_until = now_ms();
  a->refined++;
  a->refine--;
  a->refine_at = start + fmax(REFINE_INTERVAL, a->cfg.interval);
  if (encoder_takes_qp(a->encoder)) { if (!rate_coarse(&a->rate)) a->refine = 0; }
  /* 内蔵のレート制御では仕上がりが分からないので、ほぼ空のフレームが続いたら終える。 */
  else if (a->frame_size < (size_t)encoder_width(a->encoder) * encoder_height(a->encoder) / 1500) { if (++a->small == 3) a->refine = 0; }
  else a->small = 0;
  return true;
}

/* ---- 入力 ---- */

static void control(App *a, const uint8_t *r) {
  uint32_t value = (uint32_t)r[4] << 24 | (uint32_t)r[5] << 16 | (uint32_t)r[6] << 8 | r[7];
  switch (r[0]) {
    case CTL_ACK: flow_ack(&a->flow, value, now_ms()); break;
    case CTL_KEYFRAME: a->key = a->key_asked = true; break;
    case CTL_PAUSE:
      if (a->paused && !value) { a->key = true; a->dirty_at = now_ms(); } /* 休止中にデコーダーが破棄されていても映るように */
      a->paused = value != 0;
      break;
    default: break;
  }
}

/* false = EOF か読み取り失敗。 */
static bool read_control(App *a) {
  uint8_t data[4096];
  for (;;) {
    ssize_t n = read(STDIN_FILENO, data, sizeof data);
    if (n < 0) return errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR;
    if (n == 0) return false;
    for (ssize_t i = 0; i < n; i++) {
      a->in[a->in_used++] = data[i];
      if (a->in_used == sizeof a->in) { control(a, a->in); a->in_used = 0; }
    }
    if ((size_t)n < sizeof data) return true;
  }
}

static void read_events(App *a) {
  while (XPending(a->display)) {
    XEvent e;
    XNextEvent(a->display, &e);
    if (e.type == a->damage_event + XDamageNotify) {
      if (!a->dirty) a->dirty_at = now_ms();
      a->dirty = true;
    } else if (e.type == a->fixes_event + XFixesCursorNotify) a->cursor = true;
    else if (e.type == ConfigureNotify && e.xconfigure.window == a->root) {
      if (!a->dirty) a->dirty_at = now_ms();
      a->geometry = a->dirty = true;
    }
  }
}

static int run(App *a) {
  sigset_t blocked, open;
  sigemptyset(&blocked);
  sigaddset(&blocked, SIGTERM);
  sigaddset(&blocked, SIGINT);
  sigaddset(&blocked, SIGHUP);
  sigprocmask(SIG_BLOCK, &blocked, &open);
  sigdelset(&open, SIGTERM);
  sigdelset(&open, SIGINT);
  sigdelset(&open, SIGHUP);
  while (!stop_signal && !a->eof) {
    read_events(a);
    double now = now_ms(), wake = INFINITY;
    if (!a->out_used && !a->paused) {
      if (a->cursor) { a->cursor = false; if (!queue_cursor(a)) return 1; }
      bool want = a->dirty || a->key || a->config, refine = !want && a->refine > 0;
      if (want || refine || a->verify_at > 0) {
        double at = want ? a->next_capture : refine ? a->refine_at : INFINITY;
        /* 取り直しは仕上げより先に済ませる。 */
        bool verify = !want && a->verify_at > 0 && a->verify_at < at;
        if (verify) at = a->verify_at;
        if (now < at) wake = at;
        else if (flow_can_send(&a->flow, now)) {
          if (!(want || verify ? step_capture(a) : step_refine(a))) return 1;
        } else if (a->key_asked && now >= a->key_at && a->flow.in_flight < FLOW_MAX_WINDOW) {
          /* 復号に失敗した側は ack を返せないことがあるので、500ms に 1 枚までは枠の外でも送る。 */
          a->key_at = now + 500;
          if (!step_capture(a)) return 1;
        } else wake = fmin(flow_deadline(&a->flow), a->key_asked && a->flow.in_flight < FLOW_MAX_WINDOW ? a->key_at : INFINITY);
      }
      if (!a->key && flow_adjust(&a->flow, encoder_bitrate(a->encoder), now)) {
        int r = encoder_set_rate(a->encoder, a->flow.factor);
        if (r < 0) { if (!recover(a)) return 1; }
        else if (r) {
          /* 開き直したエンコーダーの最初のフレームはキーフレーム。次の更新か仕上げで送る。 */
          a->config = true;
          a->key = true;
        }
        if (a->stats) complain("rate %.0f factor %.2f rtt %.1f", encoder_bitrate(a->encoder), a->flow.factor, a->flow.srtt);
      }
    }
    if (!flush_out(a)) return 0; /* 受け手がいなくなった */
    bool writing = a->out_used > 0;
    XFlush(a->display);
    /* XShmGetImage などの応答待ちで読み込まれたイベントは poll では分からない。 */
    if (XEventsQueued(a->display, QueuedAlready)) continue;
    if (!writing && !a->paused && !isfinite(wake)) {
      /* 今の周回で状態が変わった場合に備え、次の用事の時刻を求め直す。 */
      if (a->dirty || a->key || a->config) wake = a->next_capture;
      else if (a->refine > 0 || a->verify_at > 0) wake = fmin(a->refine > 0 ? a->refine_at : INFINITY, a->verify_at > 0 ? a->verify_at : INFINITY);
      else if (a->cursor) wake = now;
    }
    struct pollfd fds[3] = {
      { .fd = ConnectionNumber(a->display), .events = POLLIN },
      { .fd = STDIN_FILENO, .events = POLLIN },
      { .fd = STDOUT_FILENO, .events = writing ? POLLOUT : 0 },
    };
    struct timespec timeout = { 0, 0 };
    if (isfinite(wake)) {
      double ms = fmax(0, wake - now_ms());
      timeout.tv_sec = (time_t)(ms / 1e3);
      timeout.tv_nsec = (long)(fmod(ms, 1e3) * 1e6);
    }
    int n = ppoll(fds, 3, !writing && isfinite(wake) ? &timeout : NULL, &open);
    if (n < 0 && errno != EINTR) { complain("poll: %s", strerror(errno)); return 1; }
    if (n <= 0) continue;
    if (fds[1].revents && !read_control(a)) return 0;
    if (fds[2].revents & (POLLERR | POLLHUP | POLLNVAL)) return 0;
  }
  return 0;
}

static bool open_display(App *a) {
  a->display = XOpenDisplay(a->display_name);
  if (!a->display) { complain("X11 に接続できません: %s", a->display_name); return false; }
  XSetErrorHandler(on_x_error);
  XSetIOErrorHandler(on_x_io_error);
  a->root = DefaultRootWindow(a->display);
  int error, major = 5, minor = 0;
  if (!XDamageQueryExtension(a->display, &a->damage_event, &error) || !XFixesQueryExtension(a->display, &a->fixes_event, &error)) {
    complain("X サーバーに DAMAGE / XFIXES 拡張がありません");
    return false;
  }
  XFixesQueryVersion(a->display, &major, &minor);
  major = 1; minor = 1;
  XDamageQueryVersion(a->display, &major, &minor);
  a->shm_event = XShmQueryExtension(a->display) && !getenv("DESKTOP_VIDEO_NO_SHM") ? 0 : -1;
  XSelectInput(a->display, a->root, StructureNotifyMask);
  XFixesSelectCursorInput(a->display, a->root, XFixesDisplayCursorNotifyMask);
  a->damage = XDamageCreate(a->display, a->root, XDamageReportNonEmpty);
  a->region = XFixesCreateRegion(a->display, NULL, 0);
  return true;
}

static void close_app(App *a) {
  encoder_close(&a->encoder);
  if (a->display) { capture_free(a); XCloseDisplay(a->display); }
  rate_free(&a->rate);
  free(a->out);
}

static int probe(App *a) {
  char error[1024], escaped[2100];
  a->cfg.src_w = 1280;
  a->cfg.src_h = 720;
  a->encoder = encoder_open(&a->cfg, 0, error, sizeof error);
  if (a->encoder) printf("{\"ok\":true,\"encoder\":\"%s\"}\n", encoder_name(a->encoder));
  else {
    size_t n = 0;
    for (const char *p = error; *p; p++) {
      if (*p == '"' || *p == '\\') escaped[n++] = '\\';
      escaped[n++] = (unsigned char)*p < 32 ? ' ' : *p;
    }
    escaped[n] = 0;
    printf("{\"ok\":false,\"error\":\"%s\"}\n", escaped);
  }
  bool ok = a->encoder != NULL;
  close_app(a);
  fflush(stdout);
  return ok ? 0 : 1;
}

static bool one_of(const char *value, const char *const *list) {
  for (; *list; list++) if (!strcmp(value, *list)) return true;
  return false;
}

static int usage(void) {
  complain("使い方: desktop-video --display :N [--scale 1|0.75|0.5] [--interval 16|33|66|100] [--quality 0-9] [--encoder vaapi|nvenc|x264] [--stats]\n        desktop-video --probe [--encoder ...]");
  return 2;
}

static bool parse(App *a, int argc, char **argv) {
  static const char *const SCALES[] = { "1", "0.75", "0.5", NULL };
  static const char *const INTERVALS[] = { "16", "33", "66", "100", NULL };
  static const char *const QUALITIES[] = { "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", NULL };
  static const char *const ENCODERS[] = { "vaapi", "nvenc", "x264", NULL };
  for (int i = 1; i < argc; i++) {
    const char *name = argv[i];
    if (!strcmp(name, "--probe")) { a->probe = true; continue; }
    if (!strcmp(name, "--stats")) { a->stats = true; continue; }
    const char *value = ++i < argc ? argv[i] : NULL;
    if (!value) return false;
    if (!strcmp(name, "--display") && *value) a->display_name = value;
    else if (!strcmp(name, "--scale") && one_of(value, SCALES)) a->cfg.scale = !strcmp(value, "1") ? 1 : !strcmp(value, "0.5") ? 0.5 : 0.75;
    else if (!strcmp(name, "--interval") && one_of(value, INTERVALS)) a->cfg.interval = atoi(value);
    else if (!strcmp(name, "--quality") && one_of(value, QUALITIES)) a->cfg.quality = atoi(value);
    else if (!strcmp(name, "--encoder") && one_of(value, ENCODERS)) a->cfg.force = value;
    else return false;
  }
  return a->probe || a->display_name;
}

int main(int argc, char **argv) {
  App a = { .cfg = { .scale = 1, .interval = 33, .quality = 6 }, .dirty = true, .cursor = true, .key = true };
  a.capture.whole = true;
  if (!parse(&a, argc, argv)) return usage();
  av_log_set_level(a.stats ? AV_LOG_ERROR : AV_LOG_QUIET);
  setenv("LIBVA_MESSAGING_LEVEL", "0", 0);
  if (a.probe) { int r = probe(&a); FINISH(r); }

  signal(SIGPIPE, SIG_IGN);
  struct sigaction action = { .sa_handler = on_signal };
  sigaction(SIGTERM, &action, NULL);
  sigaction(SIGINT, &action, NULL);
  sigaction(SIGHUP, &action, NULL);
  fcntl(STDIN_FILENO, F_SETFL, fcntl(STDIN_FILENO, F_GETFL) | O_NONBLOCK);
  fcntl(STDOUT_FILENO, F_SETFL, fcntl(STDOUT_FILENO, F_GETFL) | O_NONBLOCK);

  int result = 1;
  if (open_display(&a) && capture_open(&a) && (flow_init(&a.flow, a.cfg.interval, 0.1, now_ms()), open_encoder(&a, 0))) {
    a.dirty_at = now_ms();
    result = run(&a);
  }
  if (a.stats && a.captures > a.same) {
    double n = a.captures - a.same;
    complain("stats encoder=%s captures=%u same=%u missed=%u refined=%u keys=%u bytes=%llu grab=%.2f compare=%.2f load=%.2f encode=%.2f total=%.2f max=%.2f ms",
      a.encoder ? encoder_name(a.encoder) : "-", a.captures, a.same, a.missed, a.refined, a.keys, (unsigned long long)a.bytes,
      a.sum_grab / n, a.sum_compare / n, a.sum_load / n, a.sum_encode / n, a.sum_total / n, a.max_total);
  }
  alarm(2);
  close_app(&a);
  FINISH(result);
}
