#include "flow.h"

#include <math.h>
#include <string.h>

#define SPAN_MIN 3000.0    /* 往復時間の基準を見直す間隔。変わっていなければ延ばす */
#define SPAN_MAX 24000.0
#define HOLD_MAX 30000.0
#define PATIENCE_MIN 30000.0 /* 復号待ちと分かってから、画質を下げずにいる時間 */
#define PATIENCE_MAX 240000.0
#define TRIAL_FRAMES 4       /* 画質を下げた効果を判定する枚数と、判定をあきらめる時間 */
#define TRIAL_SPAN 5000.0
#define PROBE_WAIT 300.0   /* 測り直し中に ack を待つ時間 */
#define PROOF_SIZE 30000   /* 回線の太さを確かめるのに使う 1 枚の最小の大きさ */

void flow_init(Flow *f, double interval, double min_factor, double now) {
  memset(f, 0, sizeof *f);
  f->interval = interval;
  f->min_factor = min_factor;
  f->base.rtt = f->low.rtt = INFINITY;
  f->base_since = now;
  f->base_span = SPAN_MIN;
  f->probing = true;
  f->probe_after = 1; /* 最初の 1 枚は大きく、復号の準備も含むので当てにしない */
  f->open = 2;
  f->backoff = 1;
  f->factor = 1;
  f->changed_at = now;
  f->raised_at = -1e9;
  f->hold = f->hold_min = 3000;
  f->spacing = interval;
}

/* 自分自身の送信（と復号）にかかった分を除いた往復時間。 */
static double travel(const Flow *f, RttSample s) { return fmax(0, s.rtt - (double)s.size * f->cost); }

/* 往復時間に、揺らぎの余裕（25% と、8ms か実測の揺れの大きいほう）を足す。前のフレームとの重なりがこれを超えたら、待ち行列がある。 */
static double allowance(const Flow *f, double rtt) { return rtt * 1.25 + fmax(8, f->jitter); }

int flow_window(const Flow *f) {
  if (f->probing) return 1;
  if (!isfinite(f->base.rtt)) return f->open < 3 ? f->open : 3;
  /* 往復分を埋める枚数 + 1。待ち行列は作らない。 */
  int n = (int)ceil(allowance(f, travel(f, f->base)) / fmax(f->interval, f->spacing)) + 1;
  return n < 2 ? 2 : n > f->open ? f->open : n;
}

static double timeout_ms(const Flow *f) {
  if (f->probing) return fmax(PROBE_WAIT, f->srtt * 1.5);
  double t = f->srtt * 3;
  return (t < 1000 ? 1000 : t > 3000 ? 3000 : t) * f->backoff;
}

/* ack 待ちの最古のフレーム。なければ -1。 */
static int oldest(const Flow *f) {
  for (uint32_t s = f->last_acked + 1; s != f->last_sent + 1; s++)
    if (f->ring[s % FLOW_RING].open && f->ring[s % FLOW_RING].seq == s) return (int)(s % FLOW_RING);
  return -1;
}

double flow_deadline(const Flow *f) {
  int i = oldest(f);
  if (i < 0) return 0;
  return fmax(f->ring[i].sent, f->released_at) + timeout_ms(f);
}

bool flow_can_send(Flow *f, double now) {
  if (f->in_flight < flow_window(f)) return true;
  if (now < flow_deadline(f)) return false;
  /* ack が途絶えた。1 枚分だけ枠を戻して様子を見る（回線が詰まっていれば溜めない）。 */
  int i = oldest(f);
  if (i >= 0) { f->ring[i].open = false; f->in_flight--; }
  f->released_at = now;
  if (f->probing) {
    /* 次のフレームが来るまで直前の 1 枚を出さない復号器では 1 枚だけの測定ができない。2 回目であきらめる。 */
    if (++f->probe_misses > 1) { f->probing = false; f->low.rtt = INFINITY; f->base_since = now; }
    return f->in_flight < flow_window(f);
  }
  f->backoff = fmin(f->backoff * 1.5, 2);
  f->stalled = true;
  return f->in_flight < flow_window(f);
}

void flow_sent(Flow *f, uint32_t seq, size_t size, double now) {
  int i = (int)(seq % FLOW_RING);
  if (f->ring[i].open) { f->ring[i].open = false; f->in_flight--; }
  bool alone = f->last_acked + 1 == seq;
  f->in_flight++;
  f->ring[i].seq = seq; f->ring[i].size = size; f->ring[i].sent = now; f->ring[i].open = true;
  f->ring[i].alone = alone;
  f->ring[i].limited = f->in_flight >= flow_window(f);
  /* 届く速さは「送った時点で届いていた所」からの差で測る。ack がまとめて届いても狂いにくい。 */
  f->ring[i].from_at = alone ? now : f->acked_at;
  f->ring[i].from_seq = f->last_acked;
  f->ring[i].from_bytes = f->acked_bytes;
  f->last_sent = seq;
}

/* このフレームは待たされずに届いた。 */
static void mark_idle(Flow *f, int at, double now) {
  f->idle_seq = f->ring[at].seq;
  f->idle_at = now;
  f->idle_bytes = f->acked_bytes;
}

/* 1 枚・1 バイトあたりの所要時間を学ぶ。画面の更新が遅いだけの区間や、枠が小さくて回線が空いている区間を
 * 回線の遅さと取り違えないよう、回線（か復号）で待たされたフレームと、これまでの想定より速かったときだけ使う。
 * previous は 1 つ前の ack の時刻、chunk は今回の ack で届いた量。 */
static void learn_speed(Flow *f, int at, double previous, double chunk, double now) {
  if (f->ring[at].alone || !isfinite(f->base.rtt) || chunk <= 0) { mark_idle(f, at, now); return; }
  /* 速さをまだ知らなければ、今回の間隔を仮に当てはめる。小さいフレームから大きめに見積もることはしない。 */
  double cost = f->cost > 0 ? f->cost : (now - previous) / fmax(chunk, (double)f->base.size);
  bool queued = previous - f->ring[at].sent >= allowance(f, fmax(0, f->base.rtt - (double)f->base.size * cost));
  /* 送った時点（待たされ始めたのが後なら、その時点）で届いていた所からの平均。ack の届き方のむらに左右されにくい。 */
  bool late_start = queued && (int32_t)(f->idle_seq - f->ring[at].from_seq) > 0;
  double span = now - (late_start ? f->idle_at : f->ring[at].from_at);
  double bytes = f->acked_bytes - (late_start ? f->idle_bytes : f->ring[at].from_bytes);
  double frames = f->ring[at].seq - (late_start ? f->idle_seq : f->ring[at].from_seq);
  if (!queued) mark_idle(f, at, now);
  if (span <= 0 || bytes <= 0) return;
  double spacing = span / frames;
  cost = span / bytes;
  if (queued) {
    bool first = f->cost <= 0;
    f->spacing = first ? spacing : f->spacing * 0.75 + spacing * 0.25;
    f->cost = first ? cost : f->cost * 0.75 + cost * 0.25;
    /* レートを変えたあとに送った分だけで平均を取り、効果の判定に使う。 */
    if ((int32_t)(f->ring[at].from_seq - f->settle_seq) >= 0) {
      f->sum_spacing += spacing;
      f->sum_size += bytes / frames;
      f->queued_n++;
    }
  } else {
    if (spacing < f->spacing) f->spacing = f->spacing * 0.75 + spacing * 0.25;
    if (cost < f->cost) f->cost = f->cost * 0.75 + cost * 0.25;
  }
}

static void probe(Flow *f) {
  f->probing = true;
  f->probe_misses = 0;
  f->probe_after = f->last_sent;
}

static double slack(const Flow *f) { return fmax(8, travel(f, f->base) * 0.15); }

/* 往復時間の基準を更新する。 */
static void learn_base(Flow *f, uint32_t seq, RttSample s, bool alone, double now) {
  if (f->probing && alone && (int32_t)(seq - f->probe_after) > 0) {
    if (f->probe_after > 1) {
      f->base_span = travel(f, s) > travel(f, f->base) + slack(f) ? SPAN_MIN : fmin(f->base_span * 2, SPAN_MAX);
      f->base = s;
    }
    f->probing = false;
    f->low = s;
    f->base_since = now;
  }
  if (!isfinite(f->base.rtt) || travel(f, s) < travel(f, f->base)) f->base = s;
  if (!isfinite(f->low.rtt) || travel(f, s) < travel(f, f->low)) f->low = s;
  if (f->probing || now - f->base_since <= f->base_span) return;
  /* 一定時間、基準に近い値が出ていない。経路が遠くなったのか、自分の待ち行列なのかは
   * 流したままでは区別できないので、いったん空にして 1 枚だけで測り直す。 */
  if (travel(f, f->low) > travel(f, f->base) + slack(f)) probe(f);
  f->low.rtt = INFINITY;
  f->base_since = now;
}

static bool proves(const Flow *f, RttSample s) {
  return s.size >= PROOF_SIZE && (double)s.size >= (double)f->base.size * 1.5 && s.rtt - f->base.rtt <= f->interval;
}

void flow_ack(Flow *f, uint32_t seq, double now) {
  /* 未送信・処理済みの番号は無視。WebSocket は順序を守るので ack は累積として扱う。 */
  if ((int32_t)(seq - f->last_acked) <= 0 || (int32_t)(seq - f->last_sent) > 0) return;
  int at = (int)(seq % FLOW_RING);
  size_t bytes = 0;
  for (uint32_t s = f->last_acked + 1; s != seq + 1; s++) {
    int i = (int)(s % FLOW_RING);
    if (f->ring[i].seq != s) continue;
    bytes += f->ring[i].size;
    if (f->ring[i].open) { f->ring[i].open = false; f->in_flight--; }
  }
  f->acked[f->acked_n % FLOW_RING].at = now;
  f->acked[f->acked_n % FLOW_RING].size = bytes;
  f->acked_n++;
  f->acked_bytes += (double)bytes;
  double previous = f->acked_at;
  f->acked_at = now;
  f->last_acked = seq;
  f->backoff = 1;
  if (f->ring[at].seq != seq) return;
  RttSample sample = { now - f->ring[at].sent, f->ring[at].size };
  if (seq == 1) f->first = sample;
  double moved = fabs(travel(f, sample) - travel(f, f->previous));
  if (f->ring[(seq - 1) % FLOW_RING].seq == seq - 1 && seq > 2) f->jitter += (fmin(moved, 100) - f->jitter) / 16;
  f->previous = sample;
  learn_speed(f, at, previous, (double)bytes, now);
  learn_base(f, seq, sample, f->ring[at].alone, now);
  f->srtt = f->srtt > 0 ? f->srtt * 0.875 + sample.rtt * 0.125 : sample.rtt;
  if (f->probing) return;
  /* 枠は 2 枚から始め、使い切るたびに広げる（1 往復で 2 倍）。詰まり始めれば spacing が上限を決める。
   * 小さなフレームとほとんど変わらない時間で大きなフレームが届いていれば、回線は十分に太いので待たない。 */
  if (f->open < FLOW_MAX_WINDOW) {
    if (proves(f, sample) || proves(f, f->first)) f->open = FLOW_MAX_WINDOW;
    else if (f->ring[at].limited) f->open++;
  }
  if ((int32_t)(seq - f->settle_seq) > 0) {
    double extra = sample.rtt - travel(f, f->base);
    if (extra > 150) f->spike = (double)sample.size * 8000 / extra;
    f->rtt[f->rtt_n % 4] = travel(f, sample); f->rtt_at[f->rtt_n % 4] = now;
    f->rtt_n = f->rtt_n >= 400 ? 4 + (f->rtt_n + 1) % 4 : f->rtt_n + 1;
  }
}

void flow_late(Flow *f, double ms) { f->late = f->late * 0.8 + ms * 0.2; }

double flow_delivered(const Flow *f, double now) {
  double bytes = 0;
  unsigned n = f->acked_n < FLOW_RING ? f->acked_n : FLOW_RING;
  for (unsigned i = 0; i < n; i++) if (now - f->acked[i].at <= 1000) bytes += (double)f->acked[i].size;
  return bytes * 8;
}

/* 詰まっている間に実際に届いている速さ (bit/s)。分からなければ 0。 */
static double throughput(const Flow *f, double now) {
  double bytes = 0, first = 0, last = 0;
  int count = 0;
  unsigned n = f->acked_n < FLOW_RING ? f->acked_n : FLOW_RING;
  for (unsigned i = 1; i <= n; i++) {
    unsigned k = (f->acked_n - i) % FLOW_RING;
    if (now - f->acked[k].at > 700 || f->acked[k].at < f->changed_at) break;
    if (!count++) last = f->acked[k].at;
    first = f->acked[k].at;
    bytes += (double)f->acked[k].size;
    if (i == n) break;
  }
  if (count < 3 || last - first < 50) return 0;
  /* 最も古い ack の分は、その前の間隔が分からないので少し多めに出る。 */
  return bytes * 8000 / (last - first) * (count - 1) / count;
}

/* レートを変えた。これより前の測定は使わない。 */
static void changed(Flow *f, double now) {
  f->changed_at = now;
  f->settle_seq = f->last_sent + 1;
  f->late = f->trial_spacing = f->sum_spacing = f->sum_size = 0;
  f->rtt_n = f->queued_n = 0;
}

bool flow_adjust(Flow *f, double bps, double now) {
  double base = travel(f, f->base), least = INFINITY;
  if (f->rtt_n >= 4) for (int i = 0; i < 4; i++) {
    if (now - f->rtt_at[i] > 1000) { least = INFINITY; break; }
    least = fmin(least, f->rtt[i]);
  }
  bool queued = isfinite(least) && least > base + fmax(30, base * 0.3);
  /* 20ms 分以上ある 1 枚が、想定の半分より遅く届いたら、統計を待たずに下げる。 */
  double old = f->factor, since = now - f->changed_at, spike = f->spike;
  f->spike = 0;
  bool narrow = spike > bps * 0.05 && spike < bps * 0.5;
  /* 枠が埋まっていて、届く間隔が目標に足りないときも遅い。 */
  bool slow = queued || f->late > f->interval || (f->late > f->interval * 0.3 && f->spacing > f->interval * 1.3);
  if (f->patience_until > now) {
    if (f->spacing > f->patient_spacing * 1.5) f->patience_until = f->patience = 0; /* 今度は回線が細くなった */
    else slow = false;
  }
  bool congested = slow || narrow || f->stalled;
  if (since > TRIAL_SPAN) f->trial_spacing = 0;
  if (congested) {
    if (since < fmax(300, f->srtt * 2) && !(narrow && f->settle_seq == 0)) return false;
    /* 1 枚を小さくしても届く間隔が縮まないなら、遅いのは復号で、画質を下げても得がない。元に戻して様子を見る。 */
    double spacing = f->queued_n ? f->sum_spacing / f->queued_n : 0, size = f->queued_n ? f->sum_size / f->queued_n : 0;
    if (f->trial_spacing > 0 && f->queued_n >= TRIAL_FRAMES && !f->stalled && size < f->trial_size * 0.8) {
      if (spacing > f->trial_spacing * fmax(0.85, 0.5 + 0.5 * size / f->trial_size)) {
        f->patience = f->patience > 0 ? fmin(f->patience * 2, PATIENCE_MAX) : PATIENCE_MIN;
        f->patience_until = now + f->patience;
        f->patient_spacing = spacing;
        f->factor = f->trial_factor;
        changed(f, now);
        probe(f); /* 経路が遠くなったせいかもしれないので、往復時間も測り直す */
        return f->factor > old;
      }
      f->trial_spacing = f->patience = 0;
    }
    /* 効果を判定できるだけの枚数が届くまでは待つ。 */
    if (!narrow && !f->stalled && f->queued_n < (f->trial_spacing > 0 ? TRIAL_FRAMES : 2) && since < 1000) return false;
    double got = throughput(f, now);
    if (!got && narrow) got = spike;
    /* すでに指定より多く届いているなら、QP の上限で決まっている。これ以上下げても減らない。 */
    if (got > bps * 1.3 && !f->stalled) { f->late = 0; return false; }
    /* 実際に届いた量まで一度に寄せる。ただし誤検知に備えて 1 回で 1/3 未満にはしない。 */
    double next = old * 0.7;
    if (got > 0) next = fmin(old * 0.85, got * 0.85 / bps * old);
    f->factor = fmax(fmax(next, old * 0.35), f->min_factor);
    /* 上げた直後に詰まったなら、次に上げるまでの時間を延ばす。 */
    f->hold = now - f->raised_at < 5000 ? fmin(f->hold * 2, HOLD_MAX) : f->hold_min;
    f->stalled = false;
    double was[3] = { f->trial_spacing, f->trial_size, f->trial_factor };
    if (was[0] <= 0 && f->queued_n) { was[0] = spacing; was[1] = size; was[2] = old; }
    changed(f, now);
    f->trial_spacing = was[0]; f->trial_size = was[1]; f->trial_factor = was[2];
    return f->factor < old * 0.95;
  }
  /* 余裕が続き、かつ実際に帯域を使っているときだけ少しずつ戻す（再設定はキーフレームを伴うため）。 */
  if (old >= 1 || since < f->hold || flow_delivered(f, now) < bps * 0.4) return false;
  f->factor = fmin(1, old * 1.4);
  f->raised_at = now;
  changed(f, now);
  return true;
}
