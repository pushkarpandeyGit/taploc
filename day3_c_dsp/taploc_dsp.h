/*
 * TapLoc Portable C DSP (Part A: Centering + 3-Stage Biquad + Adaptive STA/LTA)
 * Pure ANSI/C99 with 32-bit float hardware-FPU math. Zero ESP-IDF dependencies.
 */

#ifndef TAPLOC_DSP_H
#define TAPLOC_DSP_H

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define TAPLOC_ADC_MIDPOINT_F    2048.0f
#define TAPLOC_DEFAULT_FS_HZ     25000.0f
#define TAPLOC_WARMUP_SETTLE_N   250U    /* 10 ms @ 25 kHz for filter transients */
#define TAPLOC_WARMUP_TOTAL_N    2500U   /* 100 ms @ 25 kHz quiet baseline */
#define TAPLOC_HOLD_SAMPLES_N    875U    /* 35 ms LTA freeze + 1-shot lock */

/* Brick 1: Single 2nd-order Biquad IIR filter section (36 bytes) */
typedef struct {
    float b0, b1, b2;
    float a1, a2;
    float x1, x2;
    float y1, y2;
} BiquadFilter_t;

/* Brick 2: Adaptive STA/LTA energy detector */
typedef struct {
    float    sta;
    float    lta;
    float    alpha_sta;
    float    alpha_lta;
    float    ratio_threshold;
    float    noise_floor;
    float    warmup_sum;
    uint32_t settle_samples;
    uint32_t warmup_samples;
    uint32_t hold_samples;
    uint32_t sample_idx;
    uint32_t freeze_until_idx;
} StaLtaDetector_t;

/* Brick 3: Complete DSP state for one piezo channel (0..3) */
typedef struct {
    float            dc_offset;
    BiquadFilter_t   hpf_100;
    BiquadFilter_t   lpf_800;
    BiquadFilter_t   notch_50;
    StaLtaDetector_t detector;
} TaplocChannelDsp_t;

/* Initialize one DSP channel (e.g., fs_hz = 25000.0f, ratio_thresh = 4.0f) */
void taploc_dsp_init(TaplocChannelDsp_t *ch, float fs_hz, float ratio_thresh);

/* Reset filter memory & detector state while keeping filter coefficients */
void taploc_dsp_reset(TaplocChannelDsp_t *ch);

/* Process one 12-bit ADC sample [0..4095]; returns true on knock rising edge */
bool taploc_dsp_step(TaplocChannelDsp_t *ch,
                     uint16_t raw_adc,
                     float *out_filtered,
                     float *out_ratio);

/* Filter-only helper for diagnostics (runs centered input through 3-stage cascade) */
float taploc_dsp_filter_only(TaplocChannelDsp_t *ch, float centered_sample);

#ifdef __cplusplus
}
#endif

#endif /* TAPLOC_DSP_H */
