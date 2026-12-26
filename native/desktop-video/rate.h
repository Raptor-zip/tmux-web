#ifndef DESKTOP_VIDEO_RATE_H
#define DESKTOP_VIDEO_RATE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/** フレームごとの QP を決める。
 * 画面を 16x16 のブロックに分け、変化した数と、粗いまま映っている数から符号量を見積もる。
 * 大きな変化は粗い 1 枚で素早く送り、余裕ができたら同じ画面を細かい QP で上書きする。
 */
typedef struct {
  int cols, rows, width, height;
  uint8_t *shown;       /* 各ブロックを最後に送った QP。RATE_STALE = 変化してまだ送っていない */
  double cost, recost;  /* QP 30 での 1 ブロックあたりの bit 数（新しく送る場合 / 細かくし直す場合。実績で補正） */
  double tokens, at;    /* 使ってよい bit 数。ビットレートに応じて時間で増える */
  double fresh, redo;   /* 直前の見積もりに使ったブロック数（QP 30 換算） */
  int sharp, coarse;    /* QP の範囲。sharp は仕上がり */
} Rate;

#define RATE_STALE 255

bool rate_init(Rate *r, int width, int height, int quality, double now);
void rate_free(Rate *r);
/** 直前の画面と比べ、変化したブロック数を返す。previous が NULL なら全体。 */
int rate_compare(Rate *r, const uint8_t *previous, const uint8_t *current, int stride);
/** factor は通信状況による倍率。細い回線では QP の上限も緩める。 */
int rate_pick(Rate *r, bool key, bool refine, double bits_per_second, double factor, double now);
void rate_done(Rate *r, bool key, int qp, size_t bytes);
/** 品質ごとの仕上がり QP。 */
int rate_sharp(int quality);
/** まだ仕上がっていないブロックがあるか。 */
bool rate_coarse(const Rate *r);

#endif
