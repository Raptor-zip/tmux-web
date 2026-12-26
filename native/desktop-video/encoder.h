#ifndef DESKTOP_VIDEO_ENCODER_H
#define DESKTOP_VIDEO_ENCODER_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "shrink.h"

typedef struct Encoder Encoder;

typedef struct {
  const char *force;     /* "vaapi" / "nvenc" / "x264"。NULL なら自動 */
  int src_w, src_h;      /* 取り込む画面の大きさ（奇数可） */
  double scale;
  int interval;          /* ms */
  int quality;           /* 0..9 */
} EncoderConfig;

/** 実際に 1 枚符号化できた最初のエンコーダーを返す。skip 個の候補は飛ばす。 */
Encoder *encoder_open(const EncoderConfig *cfg, int skip, char *error, size_t error_size);
void encoder_close(Encoder **enc);
/** BGRX の画面を取り込んで縮小・色変換まで済ませる。changed は前回から変わった範囲（NULL なら全体）。 */
int encoder_load(Encoder *enc, const uint8_t *pixels, int stride, const Box *changed);
/** フレームごとに QP を指定できるか。できないものは内蔵のレート制御に任せる。 */
bool encoder_takes_qp(const Encoder *enc);
/** 最後に取り込んだ画面を符号化する。data は次の呼び出しまで有効。 */
int encoder_encode(Encoder *enc, bool key, int qp, const uint8_t **data, size_t *size, bool *is_key);
/** ビットレートを基準の factor 倍にする。1 = 開き直した（次はキーフレーム）、0 = そのまま変更、<0 = 失敗。 */
int encoder_set_rate(Encoder *enc, double factor);
double encoder_bitrate(const Encoder *enc);
const char *encoder_name(const Encoder *enc);
/** SPS から作った "avc1.PPCCLL"。 */
const char *encoder_codec(const Encoder *enc);
int encoder_width(const Encoder *enc);
int encoder_height(const Encoder *enc);
int encoder_index(const Encoder *enc);

#endif
