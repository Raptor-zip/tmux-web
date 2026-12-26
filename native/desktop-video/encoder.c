#include "encoder.h"
#include "rate.h"

#include <dirent.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include <libavcodec/avcodec.h>
#include <libavutil/hwcontext.h>
#include <libavutil/hwcontext_vaapi.h>
#include <libavutil/opt.h>
#include <libswscale/swscale.h>
#include <va/va.h>
#include <va/va_vpp.h>

enum Kind { VAAPI, NVENC, X264 };

struct Encoder {
  enum Kind kind;
  EncoderConfig cfg;
  int index;
  int crop_w, crop_h;               /* 4:2:0 にするため偶数へ切り詰めた取り込み範囲 */
  int width, height;
  bool takes_qp;
  double base_rate, rate, factor;
  AVCodecContext *codec;
  AVPacket *packet;
  AVFrame *picture;                 /* 符号化する画面 */
  struct SwsContext *sws;
  bool shrinks, loaded;             /* NVENC: BGRX のまま縮小する / 全体を一度は縮小した */
  int64_t pts;
  char codec_string[16];
  uint8_t *patched;                 /* NVENC のキーフレームを書き直す領域 */
  size_t patched_size;
  /* VAAPI: BGRX で転送し、色変換と縮小は GPU で行う。 */
  AVBufferRef *device, *rgb_frames, *yuv_frames;
  AVFrame *rgb;
  VADisplay va;
  VAConfigID vpp_config;
  VAContextID vpp;
};

static const char *const NAMES[] = { "h264_vaapi", "h264_nvenc", "libx264" };
/* 1920x1200・60fps での Mbps。 */
static const double RATE[10] = { 2, 3, 4.5, 7, 10, 15, 22, 32, 45, 60 };
/* QP を指定するときの基準値。実際の QP は画面全体の ROI で差分として渡す。
 * エンコーダーを開き直さないため、画質やレートを変えてもキーフレームが要らない。 */
#define BASE_QP 30

static void no_free(void *opaque, uint8_t *data) { (void)opaque; (void)data; }

/* 呼び出し側の画面メモリを、コピーせず AVFrame として見せる。 */
static AVFrame *wrap(const Encoder *e, const uint8_t *pixels, int stride) {
  AVFrame *f = av_frame_alloc();
  if (!f) return NULL;
  f->format = AV_PIX_FMT_BGR0;
  f->width = e->crop_w;
  f->height = e->crop_h;
  f->data[0] = (uint8_t *)(uintptr_t)pixels;
  f->linesize[0] = stride;
  f->buf[0] = av_buffer_create(f->data[0], (size_t)stride * e->crop_h, no_free, NULL, 0);
  if (!f->buf[0]) av_frame_free(&f);
  return f;
}

static void codec_close(Encoder *e) {
  if (e->packet) av_packet_unref(e->packet);
  avcodec_free_context(&e->codec);
}

static int codec_open(Encoder *e) {
  const AVCodec *codec = avcodec_find_encoder_by_name(NAMES[e->kind]);
  if (!codec) return AVERROR_ENCODER_NOT_FOUND;
  codec_close(e);
  AVCodecContext *c = e->codec = avcodec_alloc_context3(codec);
  if (!c) return AVERROR(ENOMEM);
  int fps = (int)lround(1000.0 / e->cfg.interval);
  e->rate = e->base_rate * e->factor;
  c->width = e->width;
  c->height = e->height;
  c->time_base = (AVRational){ 1, fps };
  c->framerate = (AVRational){ fps, 1 };
  c->sample_aspect_ratio = (AVRational){ 1, 1 };
  c->max_b_frames = 0;
  c->refs = 1;
  c->gop_size = 1 << 24;
  c->flags |= AV_CODEC_FLAG_LOW_DELAY;
  c->i_quant_factor = 1;
  if (!e->takes_qp) {
    c->bit_rate = c->rc_max_rate = (int64_t)e->rate;
    /* 1 枚の突出を 50ms 分までに抑える。QP の上限を付けると守られなくなるので付けない。
     * 下限は仕上がりの QP。これ以上は見た目が変わらず帯域だけを使う。 */
    c->qmin = rate_sharp(e->cfg.quality);
    c->rc_buffer_size = (int)(e->rate / 20);
    c->rc_initial_buffer_occupancy = c->rc_buffer_size;
  }
  c->color_range = AVCOL_RANGE_MPEG;
  c->color_primaries = AVCOL_PRI_BT709;
  c->color_trc = AVCOL_TRC_BT709;
  c->colorspace = AVCOL_SPC_BT709;
  c->chroma_sample_location = AVCHROMA_LOC_LEFT;
  switch (e->kind) {
    case VAAPI:
      c->pix_fmt = AV_PIX_FMT_VAAPI;
      c->profile = FF_PROFILE_H264_HIGH;
      c->hw_frames_ctx = av_buffer_ref(e->yuv_frames);
      if (!c->hw_frames_ctx) return AVERROR(ENOMEM);
      av_opt_set(c->priv_data, "rc_mode", e->takes_qp ? "CQP" : "VBR", 0);
      if (e->takes_qp) av_opt_set_int(c->priv_data, "qp", BASE_QP, 0);
      av_opt_set(c->priv_data, "async_depth", "1", 0);
      av_opt_set(c->priv_data, "sei", "0", 0);
      break;
    case NVENC:
      c->pix_fmt = (enum AVPixelFormat)e->picture->format;
      av_opt_set(c->priv_data, "preset", "p4", 0);
      av_opt_set(c->priv_data, "tune", "ull", 0);
      av_opt_set(c->priv_data, "rc", "vbr", 0);
      av_opt_set(c->priv_data, "multipass", "qres", 0);
      av_opt_set(c->priv_data, "zerolatency", "1", 0);
      av_opt_set(c->priv_data, "delay", "0", 0);
      av_opt_set(c->priv_data, "forced-idr", "1", 0);
      break;
    case X264:
      c->pix_fmt = AV_PIX_FMT_YUV420P;
      c->thread_count = (int)fmax(1, fmin(8, sysconf(_SC_NPROCESSORS_ONLN) / 2.0));
      av_opt_set(c->priv_data, "preset", "ultrafast", 0);
      av_opt_set(c->priv_data, "tune", "zerolatency", 0);
      if (e->takes_qp) {
        /* qcomp=1 で QP を一定にし、ROI を効かせるために AQ をほぼ 0 の強さで有効にする。 */
        c->qcompress = 1;
        av_opt_set_int(c->priv_data, "crf", BASE_QP, 0);
        av_opt_set(c->priv_data, "aq-mode", "variance", 0);
        av_opt_set_double(c->priv_data, "aq-strength", 0.01, 0);
      }
      av_opt_set(c->priv_data, "forced-idr", "1", 0);
      break;
  }
  return avcodec_open2(c, codec, NULL);
}

static AVBufferRef *vaapi_frames(AVBufferRef *device, enum AVPixelFormat format, int w, int h) {
  AVBufferRef *ref = av_hwframe_ctx_alloc(device);
  if (!ref) return NULL;
  AVHWFramesContext *f = (AVHWFramesContext *)ref->data;
  f->format = AV_PIX_FMT_VAAPI;
  f->sw_format = format;
  f->width = w;
  f->height = h;
  if (av_hwframe_ctx_init(ref) < 0) av_buffer_unref(&ref);
  return ref;
}

static int vaapi_setup(Encoder *e, const char *node) {
  int r = av_hwdevice_ctx_create(&e->device, AV_HWDEVICE_TYPE_VAAPI, node, NULL, 0);
  if (r < 0) return r;
  AVHWDeviceContext *device = (AVHWDeviceContext *)e->device->data;
  e->va = ((AVVAAPIDeviceContext *)device->hwctx)->display;
  e->rgb_frames = vaapi_frames(e->device, AV_PIX_FMT_BGR0, e->crop_w, e->crop_h);
  e->yuv_frames = vaapi_frames(e->device, AV_PIX_FMT_NV12, e->width, e->height);
  e->rgb = av_frame_alloc();
  if (!e->rgb_frames || !e->yuv_frames || !e->rgb) return AVERROR(ENOSYS);
  if ((r = av_hwframe_get_buffer(e->rgb_frames, e->rgb, 0)) < 0) return r;
  if ((r = av_hwframe_get_buffer(e->yuv_frames, e->picture, 0)) < 0) return r;
  if (vaCreateConfig(e->va, VAProfileNone, VAEntrypointVideoProc, NULL, 0, &e->vpp_config) != VA_STATUS_SUCCESS)
    return AVERROR(ENOSYS);
  VASurfaceID target = (VASurfaceID)(uintptr_t)e->picture->data[3];
  if (vaCreateContext(e->va, e->vpp_config, e->width, e->height, VA_PROGRESSIVE, &target, 1, &e->vpp) != VA_STATUS_SUCCESS)
    return AVERROR(ENOSYS);
  return 0;
}

static int vaapi_load(Encoder *e, const AVFrame *source) {
  int r = av_hwframe_transfer_data(e->rgb, source, 0);
  if (r < 0) return r;
  VARectangle from = { 0, 0, (uint16_t)e->crop_w, (uint16_t)e->crop_h };
  VARectangle to = { 0, 0, (uint16_t)e->width, (uint16_t)e->height };
  VAProcPipelineParameterBuffer p = {
    .surface = (VASurfaceID)(uintptr_t)e->rgb->data[3],
    .surface_region = &from,
    .output_region = &to,
    .output_background_color = 0xff000000,
    .filter_flags = VA_FILTER_SCALING_HQ,
    .output_color_standard = VAProcColorStandardBT709,
    .input_color_properties = { .color_range = VA_SOURCE_RANGE_FULL },
    .output_color_properties = { .color_range = VA_SOURCE_RANGE_REDUCED, .chroma_sample_location = VA_CHROMA_SITING_HORIZONTAL_LEFT | VA_CHROMA_SITING_VERTICAL_CENTER },
  };
  VABufferID buffer;
  VASurfaceID target = (VASurfaceID)(uintptr_t)e->picture->data[3];
  if (vaCreateBuffer(e->va, e->vpp, VAProcPipelineParameterBufferType, sizeof p, 1, &p, &buffer) != VA_STATUS_SUCCESS)
    return AVERROR(EIO);
  VAStatus s = vaBeginPicture(e->va, e->vpp, target);
  if (s == VA_STATUS_SUCCESS) {
    s = vaRenderPicture(e->va, e->vpp, &buffer, 1);
    VAStatus end = vaEndPicture(e->va, e->vpp);
    if (s == VA_STATUS_SUCCESS) s = end;
  }
  vaDestroyBuffer(e->va, buffer);
  return s == VA_STATUS_SUCCESS ? 0 : AVERROR(EIO);
}

static int software_setup(Encoder *e) {
  bool plain = e->width == e->crop_w && e->height == e->crop_h;
  /* NVENC は BGRX を直接受け取れるので、等倍なら CPU で色変換しない。 */
  if (e->kind == NVENC && plain) { e->picture->format = AV_PIX_FMT_BGR0; return 0; }
  /* 縮小も BGRX のまま行えば、変わった範囲だけで済み、色変換は GPU に任せられる。 */
  e->shrinks = e->kind == NVENC && shrink_supported(e->crop_w, e->crop_h, e->width, e->height);
  enum AVPixelFormat format = e->shrinks ? AV_PIX_FMT_BGR0 : e->kind == NVENC ? AV_PIX_FMT_NV12 : AV_PIX_FMT_YUV420P;
  e->picture->format = format;
  e->picture->width = e->width;
  e->picture->height = e->height;
  int r = av_frame_get_buffer(e->picture, 0);
  if (r < 0 || e->shrinks) return r;
  struct SwsContext *s = e->sws = sws_alloc_context();
  if (!s) return AVERROR(ENOMEM);
  av_opt_set_int(s, "srcw", e->crop_w, 0);
  av_opt_set_int(s, "srch", e->crop_h, 0);
  av_opt_set_int(s, "src_format", AV_PIX_FMT_BGR0, 0);
  av_opt_set_int(s, "dstw", e->width, 0);
  av_opt_set_int(s, "dsth", e->height, 0);
  av_opt_set_int(s, "dst_format", format, 0);
  /* AREA は等倍の輝度をそのまま通し、色は上下 2 行を平均する。POINT は 1 行おきに捨てるため 1px の色線が消え、
   * FAST_BILINEAR は文字がにじむ。 */
  av_opt_set_int(s, "sws_flags", SWS_AREA, 0);
  av_opt_set_int(s, "threads", (int)fmax(1, fmin(4, sysconf(_SC_NPROCESSORS_ONLN) / 2.0)), 0);
  if ((r = sws_init_context(s, NULL, NULL)) < 0) return r;
  /* 初期化の後に呼ばないと、並列処理用の内部コンテキストに伝わらない。 */
  const int *bt709 = sws_getCoefficients(SWS_CS_ITU709);
  return sws_setColorspaceDetails(s, bt709, 1, bt709, 0, 0, 1 << 16, 1 << 16);
}

int encoder_load(Encoder *e, const uint8_t *pixels, int stride, const Box *changed) {
  if (e->shrinks) {
    int ready = av_frame_make_writable(e->picture);
    if (ready < 0) return ready;
    Box all = { 0, 0, e->crop_w, e->crop_h };
    shrink(pixels, stride, e->crop_w, e->crop_h, e->picture->data[0], e->picture->linesize[0], e->width, changed && e->loaded ? *changed : all);
    e->loaded = true;
    return 0;
  }
  AVFrame *source = wrap(e, pixels, stride);
  if (!source) return AVERROR(ENOMEM);
  int r = 0;
  if (e->kind == VAAPI) r = vaapi_load(e, source);
  else if (!e->sws) { av_frame_unref(e->picture); av_frame_move_ref(e->picture, source); }
  else if ((r = av_frame_make_writable(e->picture)) >= 0) r = sws_scale_frame(e->sws, e->picture, source);
  av_frame_free(&source);
  return r < 0 ? r : 0;
}

/* NVENC の SPS には bitstream_restriction がなく、並べ替え 0 と分からない復号器は数枚溜めてから表示する。
 * この項目は VUI の最後（終端ビットの直前）にあるので、フラグを立てて中身を書き足す。 */
static int declare_no_reorder(Encoder *e, const uint8_t **data, size_t *size) {
  const uint8_t *p = *data;
  size_t n = *size, start = 0, end;
  while (start + 4 < n && (p[start] || p[start + 1] || p[start + 2] != 1 || (p[start + 3] & 0x1f) != 7)) start++;
  if (start + 4 >= n) return 0;
  start += 3;
  for (end = start; end + 2 < n && (p[end] || p[end + 1] || p[end + 2] > 1); end++) { /* 次の開始コードまで */ }
  uint8_t raw[256] = { 0 };
  size_t used = 0;
  for (size_t i = start, zeros = 0; i < end; i++) {
    if (zeros >= 2 && p[i] == 3) { zeros = 0; continue; }
    if (used >= sizeof raw - 8) return 0;
    raw[used++] = p[i];
    zeros = p[i] ? 0 : zeros + 1;
  }
  while (used && !raw[used - 1]) used--;
  if (used < 5) return 0;
  size_t stop = used * 8 - 1; /* 終端ビットの位置 */
  while (!(raw[stop / 8] >> (7 - stop % 8) & 1)) stop--;
  if (raw[(stop - 1) / 8] >> (7 - (stop - 1) % 8) & 1) return 0;
  /* flag=1, mv_over_boundary=1, max_bytes ue(0), max_bits ue(0), mv_h ue(15), mv_v ue(15), reorder ue(0), dpb ue(4), 終端 */
  static const char bits[] = "1" "1" "1" "1" "000010000" "000010000" "1" "00101" "1";
  size_t bit = stop - 1;
  for (const char *b = bits; *b; b++, bit++) {
    uint8_t mask = (uint8_t)(0x80 >> bit % 8);
    raw[bit / 8] = (uint8_t)(*b == '1' ? raw[bit / 8] | mask : raw[bit / 8] & ~mask);
  }
  used = (bit + 7) / 8;
  if (e->patched_size < n + sizeof raw * 2) {
    size_t want = n + n / 2 + sizeof raw * 2;
    uint8_t *grown = realloc(e->patched, want);
    if (!grown) return AVERROR(ENOMEM);
    e->patched = grown;
    e->patched_size = want;
  }
  uint8_t *out = e->patched;
  memcpy(out, p, start);
  size_t at = start;
  for (size_t i = 0, zeros = 0; i < used; i++) {
    if (zeros >= 2 && raw[i] <= 3) { out[at++] = 3; zeros = 0; }
    out[at++] = raw[i];
    zeros = raw[i] ? 0 : zeros + 1;
  }
  memcpy(out + at, p + end, n - end);
  *data = out;
  *size = at + n - end;
  return 0;
}

/* Annex B の SPS から codec 文字列を作る。 */
static void read_codec(Encoder *e, const uint8_t *p, size_t n) {
  for (size_t i = 0; i + 6 < n; i++) {
    if (p[i] || p[i + 1] || p[i + 2] != 1) continue;
    if ((p[i + 3] & 0x1f) == 7) {
      snprintf(e->codec_string, sizeof e->codec_string, "avc1.%02X%02X%02X", p[i + 4], p[i + 5], p[i + 6]);
      return;
    }
    i += 2;
  }
}

/* 画面全体を 1 つの ROI とみなし、BASE_QP からの差を渡す。 */
static int set_qp(AVFrame *f, int qp) {
  av_frame_remove_side_data(f, AV_FRAME_DATA_REGIONS_OF_INTEREST);
  if (qp == BASE_QP) return 0;
  AVFrameSideData *side = av_frame_new_side_data(f, AV_FRAME_DATA_REGIONS_OF_INTEREST, sizeof(AVRegionOfInterest));
  if (!side) return AVERROR(ENOMEM);
  *(AVRegionOfInterest *)side->data = (AVRegionOfInterest){
    .self_size = sizeof(AVRegionOfInterest), .bottom = f->height, .right = f->width, .qoffset = { qp - BASE_QP, 51 },
  };
  return 0;
}

int encoder_encode(Encoder *e, bool key, int qp, const uint8_t **data, size_t *size, bool *is_key) {
  av_packet_unref(e->packet);
  e->picture->pts = e->pts++;
  e->picture->pict_type = key ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;
  int r = e->takes_qp ? set_qp(e->picture, qp) : 0;
  if (r < 0 || (r = avcodec_send_frame(e->codec, e->picture)) < 0) return r;
  /* 遅延 0 の設定なので、同じ呼び出しで必ず出てくる。出ないエンコーダーは使わない。 */
  if ((r = avcodec_receive_packet(e->codec, e->packet)) < 0) return r;
  *data = e->packet->data;
  *size = (size_t)e->packet->size;
  *is_key = (e->packet->flags & AV_PKT_FLAG_KEY) != 0;
  if (*is_key && e->kind == NVENC && (r = declare_no_reorder(e, data, size)) < 0) return r;
  if (*is_key) read_codec(e, *data, *size);
  return 0;
}

int encoder_set_rate(Encoder *e, double factor) {
  e->factor = factor;
  e->rate = e->base_rate * factor;
  if (e->takes_qp) return 0;
  if (e->kind == VAAPI) {
    int r = codec_open(e);
    return r < 0 ? r : 1;
  }
  /* NVENC は次の send_frame で反映する。 */
  e->codec->bit_rate = e->codec->rc_max_rate = (int64_t)e->rate;
  e->codec->rc_buffer_size = (int)(e->rate / 20);
  return 0;
}

void encoder_close(Encoder **enc) {
  Encoder *e = *enc;
  if (!e) return;
  /* NVENC は閉じずに終了すると libnvcuvid の終了処理が止まるため、必ずここを通す。 */
  codec_close(e);
  av_packet_free(&e->packet);
  free(e->patched);
  av_frame_free(&e->picture);
  av_frame_free(&e->rgb);
  sws_freeContext(e->sws);
  if (e->va) {
    if (e->vpp != VA_INVALID_ID) vaDestroyContext(e->va, e->vpp);
    if (e->vpp_config != VA_INVALID_ID) vaDestroyConfig(e->va, e->vpp_config);
  }
  av_buffer_unref(&e->rgb_frames);
  av_buffer_unref(&e->yuv_frames);
  av_buffer_unref(&e->device);
  free(e);
  *enc = NULL;
}

/* QP の指定が本当に効くかを、細かい模様の符号量で確かめる（ROI を黙って無視するドライバーがある）。 */
static bool qp_works(Encoder *e, uint8_t *pixels, int stride) {
  size_t size[2] = { 0, 0 };
  uint32_t seed = 1;
  for (int i = 0; i < 2; i++) {
    const uint8_t *data;
    bool key;
    for (size_t n = 0; n < (size_t)stride * e->crop_h; n += 4) {
      seed = seed * 1664525 + 1013904223;
      memset(pixels + n, 0x60 + (seed >> 26), 4);
    }
    if (encoder_load(e, pixels, stride, NULL) < 0 || encoder_encode(e, false, i ? 44 : 22, &data, &size[i], &key) < 0) return false;
  }
  return size[1] * 3 < size[0];
}

/* 開いて試しに符号化する。 */
static int try_open(Encoder *e, const char *node) {
  int r;
  e->picture = av_frame_alloc();
  e->packet = av_packet_alloc();
  if (!e->picture || !e->packet) return AVERROR(ENOMEM);
  if ((r = e->kind == VAAPI ? vaapi_setup(e, node) : software_setup(e)) < 0) return r;
  e->takes_qp = e->kind != NVENC && !getenv("DESKTOP_VIDEO_NO_QP"); /* 環境変数はテスト用 */
  if ((r = codec_open(e)) < 0) {
    if (e->kind != VAAPI) return r;
    e->takes_qp = false;
    if ((r = codec_open(e)) < 0) return r;
  }
  int stride = e->crop_w * 4;
  uint8_t *gray = malloc((size_t)stride * e->crop_h);
  if (!gray) return AVERROR(ENOMEM);
  memset(gray, 0x80, (size_t)stride * e->crop_h);
  const uint8_t *data;
  size_t size;
  bool key = false;
  r = encoder_load(e, gray, stride, NULL);
  if (r >= 0) r = encoder_encode(e, true, BASE_QP, &data, &size, &key);
  if (r >= 0 && (!key || !e->codec_string[0])) r = AVERROR_INVALIDDATA;
  if (r >= 0 && e->takes_qp && !qp_works(e, gray, stride)) {
    e->takes_qp = false;
    av_frame_remove_side_data(e->picture, AV_FRAME_DATA_REGIONS_OF_INTEREST);
    if ((r = codec_open(e)) >= 0) r = encoder_encode(e, true, 0, &data, &size, &key);
  }
  if (e->picture->buf[0] && e->picture->data[0] == gray) av_frame_unref(e->picture);
  free(gray);
  e->loaded = false; /* 試し符号化の灰色を残さない */
  return r;
}

/* H.264 の上限（NVENC と多くのハードウェア復号は 1 辺 4096、レベル 5.2 で 36864 ブロック）に収まる縮小率。
 * 超えたまま渡すと CPU での符号化に落ち、受け手も CPU で復号することになる。 */
static double fit_scale(int w, int h, double scale) {
  for (;; scale = scale > 0.75 ? 0.75 : scale > 0.5 ? 0.5 : scale * 0.9) {
    int sw = (int)lround(w * scale), sh = (int)lround(h * scale);
    if (sw <= 4096 && sh <= 4096 && ((sw + 15) / 16) * ((sh + 15) / 16) <= 36864) return scale;
  }
}

static int by_name(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

Encoder *encoder_open(const EncoderConfig *cfg, int skip, char *error, size_t error_size) {
  static const char *const SHORT[] = { "vaapi", "nvenc", "x264" };
  char *nodes[16];
  int count = 0, index = 0;
  Encoder *found = NULL;
  DIR *dir = opendir("/dev/dri");
  for (struct dirent *d; dir && count < 16 && (d = readdir(dir));)
    if (!strncmp(d->d_name, "renderD", 7) && asprintf(&nodes[count], "/dev/dri/%s", d->d_name) > 0) count++;
  if (dir) closedir(dir);
  qsort(nodes, (size_t)count, sizeof *nodes, by_name);
  size_t used = 0;
  error[0] = 0;
  for (int i = 0; i < count + 2 && !found; i++) {
    enum Kind kind = i < count ? VAAPI : i == count ? NVENC : X264;
    if (cfg->force && strcmp(cfg->force, SHORT[kind])) continue;
    if (index++ < skip) continue;
    Encoder *e = calloc(1, sizeof *e);
    if (!e) break;
    e->kind = kind;
    e->cfg = *cfg;
    e->index = index - 1;
    e->vpp = e->vpp_config = VA_INVALID_ID;
    e->factor = 1;
    e->crop_w = cfg->src_w & ~1;
    e->crop_h = cfg->src_h & ~1;
    double scale = fit_scale(e->crop_w, e->crop_h, cfg->scale);
    e->width = (int)lround(e->crop_w * scale) & ~1;
    e->height = (int)lround(e->crop_h * scale) & ~1;
    /* 画素数・コマ数に対しては控えめに増やす（小さい画面・低い頻度ほど 1 画素あたりの情報が多い）。 */
    e->base_rate = RATE[cfg->quality] * 1e6 * pow(e->width * (double)e->height / (1920 * 1200), 0.8) * pow(16.0 / cfg->interval, 0.6);
    int r = try_open(e, i < count ? nodes[i] : NULL);
    if (r >= 0) { found = e; break; }
    int n = snprintf(error + used, error_size - used, "%s%s%s%s: %s", used ? "; " : "", NAMES[kind], i < count ? " " : "", i < count ? nodes[i] : "", av_err2str(r));
    if (n > 0) used = fmin(used + (size_t)n, error_size - 1);
    encoder_close(&e);
  }
  for (int i = 0; i < count; i++) free(nodes[i]);
  if (!found && !error[0]) snprintf(error, error_size, "H.264 エンコーダーがありません");
  return found;
}

bool encoder_takes_qp(const Encoder *e) { return e->takes_qp; }
double encoder_bitrate(const Encoder *e) { return e->rate; }
const char *encoder_name(const Encoder *e) { return NAMES[e->kind]; }
const char *encoder_codec(const Encoder *e) { return e->codec_string; }
int encoder_width(const Encoder *e) { return e->width; }
int encoder_height(const Encoder *e) { return e->height; }
int encoder_index(const Encoder *e) { return e->index; }
