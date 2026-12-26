#include "rate.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

/* 品質 0..9 の仕上がり QP と、動いている間の QP 上限。6 以上は動作中も文字が読める範囲にする。 */
static const int SHARP[10] = { 34, 32, 30, 28, 26, 24, 21, 19, 17, 14 };
static const int COARSE[10] = { 48, 47, 46, 45, 43, 41, 38, 36, 34, 31 };
#define HALVING 7.0       /* QP をこれだけ上げると符号量が約半分になる */

bool rate_init(Rate *r, int width, int height, int quality, double now) {
  rate_free(r);
  r->width = width;
  r->height = height;
  r->cols = (width + 15) / 16;
  r->rows = (height + 15) / 16;
  r->shown = malloc((size_t)r->cols * r->rows);
  if (!r->shown) return false;
  memset(r->shown, RATE_STALE, (size_t)r->cols * r->rows);
  r->cost = 200;
  r->recost = 80;
  r->tokens = 1e12; /* 最初の見積もりで上限に丸める */
  r->at = now;
  r->sharp = SHARP[quality];
  r->coarse = COARSE[quality];
  return true;
}

void rate_free(Rate *r) { free(r->shown); memset(r, 0, sizeof *r); }

int rate_compare(Rate *r, const uint8_t *previous, const uint8_t *current, int stride) {
  int changed = 0;
  if (!previous) {
    memset(r->shown, RATE_STALE, (size_t)r->cols * r->rows);
    return r->cols * r->rows;
  }
  for (int row = 0; row < r->rows; row++) {
    uint8_t *shown = r->shown + (size_t)row * r->cols;
    uint8_t hit[4096] = { 0 };
    int left = r->cols;
    int end = row * 16 + 16 < r->height ? row * 16 + 16 : r->height;
    for (int y = row * 16; y < end && left; y++) {
      const uint8_t *a = previous + (size_t)y * stride, *b = current + (size_t)y * stride;
      if (!memcmp(a, b, (size_t)r->width * 4)) continue;
      for (int col = 0; col < r->cols; col++) {
        if (hit[col]) continue;
        size_t n = col == r->cols - 1 ? (size_t)(r->width - col * 16) * 4 : 64;
        if (memcmp(a + col * 64, b + col * 64, n)) { hit[col] = 1; shown[col] = RATE_STALE; changed++; left--; }
      }
    }
  }
  return changed;
}

int rate_pick(Rate *r, bool key, bool refine, double bps, double factor, double now) {
  double cap = bps * 0.1;
  r->tokens = fmin(cap, r->tokens + bps * (now - r->at) / 1000);
  r->at = now;
  /* 1 枚で使うのは 50ms 分まで。仕上げは次の操作の邪魔をしないよう半分にする。 */
  double allowed = fmin(r->tokens, bps * (refine ? 0.025 : 0.05));
  int total = r->cols * r->rows, count[256] = { 0 };
  for (int i = 0; i < total; i++) count[r->shown[i]]++;
  int worst = 51;
  while (worst > 0 && !count[worst]) worst--;
  int coarse = (int)fmin(48, r->coarse - 6 * log2(factor));
  if (refine && worst - 3 < coarse) coarse = worst - 3; /* 仕上げは毎回必ず前進させる */
  if (coarse < r->sharp) coarse = r->sharp;
  /* 細かい QP から順に、予算へ収まるものを探す。rough = この QP で描き直しになるブロック数。 */
  int qp = r->sharp, rough = 0;
  for (int i = r->sharp + 2; i <= 51; i++) rough += count[i];
  for (;; qp++) {
    double scale = exp2((30 - qp) / HALVING);
    r->fresh = (key ? total * 1.2 : count[RATE_STALE]) * scale;
    r->redo = key ? 0 : rough * scale;
    if (qp >= coarse || r->fresh * r->cost + r->redo * r->recost <= allowed) return qp;
    if (qp + 2 <= 51) rough -= count[qp + 2];
  }
}

/* 見積もり不足は遅延に直結するため、上げるときは速く、下げるときはゆっくり。 */
static double learn(double cost, double bits, double blocks) {
  if (blocks < 40) return cost;
  double seen = fmin(fmax(bits / blocks, 10), 3000);
  return seen > cost ? cost * 0.4 + seen * 0.6 : cost * 0.8 + seen * 0.2;
}

int rate_sharp(int quality) { return SHARP[quality]; }

void rate_done(Rate *r, bool key, int qp, size_t bytes) {
  r->tokens = fmax(r->tokens - bytes * 8.0, -1e8);
  /* どちらかが大半を占めるフレームだけから学ぶ。 */
  double fresh = r->fresh * r->cost, redo = r->redo * r->recost;
  if (fresh > redo * 3) r->cost = learn(r->cost, bytes * 8.0 - redo, r->fresh);
  else if (redo > fresh * 3) r->recost = learn(r->recost, bytes * 8.0 - fresh, r->redo);
  for (int i = 0; i < r->cols * r->rows; i++)
    if (key || r->shown[i] > qp) r->shown[i] = (uint8_t)qp;
}

bool rate_coarse(const Rate *r) {
  for (int i = 0; i < r->cols * r->rows; i++) if (r->shown[i] > r->sharp + 1) return true;
  return false;
}
