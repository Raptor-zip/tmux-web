#include "shrink.h"

#include <unistd.h>

/* 1 画素を (R,B) と (X,G) の 2 組に分け、32bit のまま 4 色を同時に平均する。 */
#define MASK 0x00ff00ffu
#define ROUND 0x00020002u

int work_threads(void) {
  static int n;
  if (!n) {
    long cpus = sysconf(_SC_NPROCESSORS_ONLN) / 2;
    n = cpus < 1 ? 1 : cpus > 4 ? 4 : (int)cpus;
  }
  return n;
}

bool shrink_supported(int src_w, int src_h, int dst_w, int dst_h) {
  if (dst_w * 2 == src_w && dst_h * 2 == src_h) return true;
  return src_w % 4 == 0 && src_h % 4 == 0 && dst_w == src_w / 4 * 3 && dst_h == src_h / 4 * 3;
}

static void half_row(const uint32_t *restrict a, const uint32_t *restrict b, uint32_t *restrict out, int from, int to) {
  for (int x = from; x < to; x++) {
    uint32_t p = a[x * 2], q = a[x * 2 + 1], r = b[x * 2], s = b[x * 2 + 1];
    uint32_t rb = ((p & MASK) + (q & MASK) + (r & MASK) + (s & MASK) + ROUND) >> 2 & MASK;
    uint32_t xg = ((p >> 8 & MASK) + (q >> 8 & MASK) + (r >> 8 & MASK) + (s >> 8 & MASK) + ROUND) >> 2 & MASK;
    out[x] = rb | xg << 8;
  }
}

/* a を near/4、b を (4 - near)/4 の重みで混ぜる。 */
static inline uint32_t blend(uint32_t a, uint32_t b, uint32_t near) {
  uint32_t far = 4 - near;
  uint32_t rb = ((a & MASK) * near + (b & MASK) * far + ROUND) >> 2 & MASK;
  uint32_t xg = ((a >> 8 & MASK) * near + (b >> 8 & MASK) * far + ROUND) >> 2 & MASK;
  return rb | xg << 8;
}

/* 4 画素を 3 画素にする。重みは 3:1、2:2、1:3。 */
static void three_quarter_row(const uint32_t *restrict a, const uint32_t *restrict b, uint32_t near, uint32_t *restrict out, int from, int to) {
  for (int i = from; i < to; i++) {
    uint32_t p[4];
    for (int k = 0; k < 4; k++) p[k] = blend(a[i * 4 + k], b[i * 4 + k], near);
    out[i * 3] = blend(p[0], p[1], 3);
    out[i * 3 + 1] = blend(p[1], p[2], 2);
    out[i * 3 + 2] = blend(p[2], p[3], 1);
  }
}

void shrink(const uint8_t *src, int src_stride, int src_w, int src_h, uint8_t *dst, int dst_stride, int dst_w, Box box) {
  bool half = dst_w * 2 == src_w;
  int unit = half ? 2 : 4, made = half ? 1 : 3;
  int right = box.x + box.w < src_w ? box.x + box.w : src_w, bottom = box.y + box.h < src_h ? box.y + box.h : src_h;
  int left = box.x / unit, end = (right + unit - 1) / unit;
  int top = box.y / unit, last = (bottom + unit - 1) / unit;
#pragma omp parallel for num_threads(work_threads()) if ((long)box.w * box.h > 500000)
  for (int i = top; i < last; i++)
    for (int k = 0; k < made; k++) {
      const uint32_t *a = (const uint32_t *)(const void *)(src + (long)(i * unit + k) * src_stride);
      const uint32_t *b = (const uint32_t *)(const void *)(src + (long)(i * unit + k + 1) * src_stride);
      uint32_t *out = (uint32_t *)(void *)(dst + (long)(i * made + k) * dst_stride);
      if (half) half_row(a, b, out, left, end);
      else three_quarter_row(a, b, (uint32_t)(3 - k), out, left, end);
    }
}
