#ifndef DESKTOP_VIDEO_FLOW_H
#define DESKTOP_VIDEO_FLOW_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define FLOW_RING 128
#define FLOW_MAX_WINDOW 30

typedef struct { double rtt; size_t size; } RttSample;

/** ack の往復時間から、送信中フレーム数の上限と符号化レートの倍率を決める。
 * 時刻はすべて ms の単調時計で、呼び出し側が渡す（単体で検証できるようにするため）。
 */
typedef struct {
  double interval;                 /* 目標のフレーム間隔 */
  double min_factor;               /* レート倍率の下限 */
  struct { uint32_t seq; size_t size; double sent, from_at, from_bytes; uint32_t from_seq; bool open, alone, limited; } ring[FLOW_RING];
  uint32_t last_sent, last_acked;  /* seq は 1 から */
  int in_flight;
  RttSample base, low;             /* 往復時間の基準（待ち行列なし）と、今の区間での最小 */
  double base_since, base_span;
  bool probing;                    /* 枠を 1 枚に絞って往復時間を測っている */
  uint32_t probe_after;            /* これより後に 1 枚だけで送ったフレームで測る */
  int probe_misses;
  int open;                        /* 枠の上限。回線の太さを確かめながら広げる */
  RttSample first;                 /* 最初のキーフレーム。太さの手がかり */
  double srtt, jitter;             /* jitter = 続く 2 枚の往復時間の差の移動平均 */
  RttSample previous;
  double acked_at, acked_bytes;
  double spacing, cost;            /* 詰まっている間に 1 枚 / 1 バイトが届くのにかかる時間。cost 0 = 詰まったことがない */
  double idle_at, idle_bytes;      /* 最後に、待たされずに届いたフレーム */
  uint32_t idle_seq;
  double sum_spacing, sum_size;    /* レートを変えてから、詰まった状態で測れた queued_n 回分の合計 */
  int queued_n;
  double trial_spacing, trial_size, trial_factor; /* 遅いので画質を下げた時点の値。効果の判定に使う。0 = 試していない */
  double patience, patience_until, patient_spacing; /* 復号待ちと分かったので、画質を下げずにいる期限 */
  double rtt[4], rtt_at[4];        /* 直近の RTT（自分の送信分を除く。突発的な 1 枚を無視するため最小値を使う） */
  int rtt_n;
  struct { double at; size_t size; } acked[FLOW_RING];
  unsigned acked_n;
  double released_at, backoff;     /* ack 消失からの復帰 */
  double late;                     /* 送信枠待ちで遅れた時間の移動平均 */
  double factor;
  double changed_at, raised_at, hold;
  double hold_min;                 /* 上げるまでの最短時間。キーフレームが要らないなら短くてよい */
  double spike;                    /* 大きなフレーム 1 枚の実測から分かった回線の細さ (bit/s)。0 = なし */
  uint32_t settle_seq;             /* これ以前のフレームは変更前のレートなので評価しない */
  bool stalled;
} Flow;

void flow_init(Flow *f, double interval, double min_factor, double now);
int flow_window(const Flow *f);
bool flow_can_send(Flow *f, double now);
/** 送信枠がないとき、次に復帰を試す時刻。 */
double flow_deadline(const Flow *f);
void flow_sent(Flow *f, uint32_t seq, size_t size, double now);
void flow_ack(Flow *f, uint32_t seq, double now);
void flow_late(Flow *f, double ms);
/** レート倍率の変更が必要なら true（新しい値は f->factor）。 */
bool flow_adjust(Flow *f, double bits_per_second, double now);
/** 直近 1 秒に届いた量 (bit/s)。 */
double flow_delivered(const Flow *f, double now);

#endif
