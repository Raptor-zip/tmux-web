/** flow.c だけを、時計と回線を模擬して動かす。X も GPU も使わない。
 *
 * 使い方: flow_sim [名前=値]...  （mbps, rtt, decode, seconds, full, floor, key, quiet, period, jitter, slower_at, slower）
 * 送信側は main.c と同じ順序（更新 → 間隔 → 送信枠）で動き、符号量は「倍率に比例、下限あり」とする。
 * 1 秒ごとに「秒 枚数 最大遅延 平均遅延 送信枠 倍率」を出力する。遅延は送信から ack まで。
 */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../flow.h"

#define NOMINAL 20e6 /* 等倍のときの指定ビットレート */

static struct { const char *name; double value; } options[] = {
  { "mbps", 100 }, { "rtt", 40 }, { "decode", 3 }, { "seconds", 10 },
  { "full", 60000 }, { "floor", 17000 }, { "key", 107000 },   /* バイト */
  { "quiet", 0 }, { "period", 150 },                          /* 最初の quiet 秒は period ms ごとに 2 KB だけ送る */
  { "jitter", 0 }, { "slower_at", 1e9 }, { "slower", 1 },     /* slower_at 秒から rtt に slower ms を足す */
};
static double get(const char *name) {
  for (size_t i = 0; i < sizeof options / sizeof *options; i++) if (!strcmp(options[i].name, name)) return options[i].value;
  abort();
}

int main(int argc, char **argv) {
  for (int k = 1; k < argc; k++) {
    char *eq = strchr(argv[k], '=');
    size_t i = 0, n = sizeof options / sizeof *options;
    while (eq && i < n && (strlen(options[i].name) != (size_t)(eq - argv[k]) || strncmp(options[i].name, argv[k], (size_t)(eq - argv[k])))) i++;
    if (!eq || i == n) { fprintf(stderr, "不明な引数: %s\n", argv[k]); return 2; }
    options[i].value = atof(eq + 1);
  }
  enum { MAX = 100000 };
  static struct { double sent, acked; } frame[MAX];
  const double interval = 16, step = 0.25, end = get("seconds") * 1000, quiet = get("quiet") * 1000;
  double link_free = 0, decoder_free = 0, last_ack = 0, next = 0, changed = 0;
  unsigned seq = 0, acked = 0;
  Flow f;
  flow_init(&f, interval, 0.04, 0);
  f.hold = f.hold_min = 1000;
  srand(1);
  int second = 0, count = 0, count_acked = 0;
  double worst = 0, sum = 0;
  for (double now = 0; now < end; now += step) {
    while (acked < seq && frame[acked + 1].acked <= now) {
      acked++;
      flow_ack(&f, acked, now);
      double latency = now - frame[acked].sent;
      worst = fmax(worst, latency);
      sum += latency;
      count_acked++;
    }
    /* 画面は 60 fps（静かな間は period ごと）で変わる。 */
    double due = fmax(next, changed);
    if (now >= due && flow_can_send(&f, now) && seq + 1 < MAX) {
      double size = seq == 0 ? get("key") : now < quiet ? 2000 : fmax(get("floor"), fmin(get("full"), NOMINAL * f.factor * interval / 8000));
      double base = get("rtt") + (now >= get("slower_at") * 1000 ? get("slower") : 0) + get("jitter") * rand() / RAND_MAX;
      seq++;
      link_free = fmax(link_free, now) + size * 8 / (get("mbps") * 1000);
      decoder_free = fmax(decoder_free, link_free + base / 2) + get("decode");
      last_ack = fmax(last_ack, decoder_free + base / 2);
      frame[seq].sent = now;
      frame[seq].acked = last_ack;
      flow_late(&f, fmin(fmax(now - due - 2, 0), interval * 2));
      flow_sent(&f, seq, (size_t)size, now);
      next = fmax(next + interval, now + interval * 0.8);
      changed = now + (now < quiet ? get("period") : 1000.0 / 60);
      count++;
    }
    flow_adjust(&f, NOMINAL * f.factor, now);
    if (now + step >= (second + 1) * 1000) {
      printf("%d %d %.0f %.0f %d %.2f\n", second, count, worst, count_acked ? sum / count_acked : 0, flow_window(&f), f.factor);
      second++;
      count = count_acked = 0;
      worst = sum = 0;
    }
  }
  return 0;
}
