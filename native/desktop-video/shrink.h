#ifndef DESKTOP_VIDEO_SHRINK_H
#define DESKTOP_VIDEO_SHRINK_H

#include <stdbool.h>
#include <stdint.h>

typedef struct { int x, y, w, h; } Box;

/** BGRX のまま面積平均で縮小できる比率か（1/2 と 3/4 の割り切れる大きさだけ）。 */
bool shrink_supported(int src_w, int src_h, int dst_w, int dst_h);
/** 元画面の box に対応する範囲だけを縮小し直す。 */
void shrink(const uint8_t *src, int src_stride, int src_w, int src_h, uint8_t *dst, int dst_stride, int dst_w, Box box);
/** 画面処理に使うスレッド数。 */
int work_threads(void);

#endif
