/*
 * TapLoc Portable C DSP Implementation
 * Uses explicit 32-bit float constants/functions so ESP32 runs on Hardware FPU.
 */

#include "taploc_dsp.h"
#include <math.h>
#include <stddef.h>

#define TAPLOC_PI_F         3.14159265f
#define TAPLOC_SQRT2_INV_F  0.70710678f  /* Butterworth Q = 1 / sqrt(2) */

static void biquad_reset_state(BiquadFilter_t *f) {
    f->x1 = 0.0f;
    f->x2 = 0.0f;
    f->y1 = 0.0f;
    f->y2 = 0.0f;
}

static void biquad_init_hpf(BiquadFilter_t *f, float fs_hz, float fc_hz) {
    float w0 = (2.0f * TAPLOC_PI_F * fc_hz) / fs_hz;
    float cosw = cosf(w0);
    float alpha = sinf(w0) * TAPLOC_SQRT2_INV_F;
    float a0 = 1.0f + alpha;

    f->b0 = ((1.0f + cosw) * 0.5f) / a0;
    f->b1 = -(1.0f + cosw) / a0;
    f->b2 = ((1.0f + cosw) * 0.5f) / a0;
    f->a1 = (-2.0f * cosw) / a0;
    f->a2 = (1.0f - alpha) / a0;
    biquad_reset_state(f);
}

static void biquad_init_lpf(BiquadFilter_t *f, float fs_hz, float fc_hz) {
    float w0 = (2.0f * TAPLOC_PI_F * fc_hz) / fs_hz;
    float cosw = cosf(w0);
    float alpha = sinf(w0) * TAPLOC_SQRT2_INV_F;
    float a0 = 1.0f + alpha;

    f->b0 = ((1.0f - cosw) * 0.5f) / a0;
    f->b1 = (1.0f - cosw) / a0;
    f->b2 = ((1.0f - cosw) * 0.5f) / a0;
    f->a1 = (-2.0f * cosw) / a0;
    f->a2 = (1.0f - alpha) / a0;
    biquad_reset_state(f);
}

static void biquad_init_notch(BiquadFilter_t *f, float fs_hz, float f0_hz, float q_factor) {
    float w0 = (2.0f * TAPLOC_PI_F * f0_hz) / fs_hz;
    float cosw = cosf(w0);
    float alpha = sinf(w0) / (2.0f * q_factor);
    float a0 = 1.0f + alpha;

    f->b0 = 1.0f / a0;
    f->b1 = (-2.0f * cosw) / a0;
    f->b2 = 1.0f / a0;
    f->a1 = (-2.0f * cosw) / a0;
    f->a2 = (1.0f - alpha) / a0;
    biquad_reset_state(f);
}

static float biquad_step(BiquadFilter_t *f, float x0) {
    float y0 = f->b0 * x0
             + f->b1 * f->x1
             + f->b2 * f->x2
             - f->a1 * f->y1
             - f->a2 * f->y2;

    /* Shift history backward before overwriting x1 / y1 */
    f->x2 = f->x1;
    f->x1 = x0;
    f->y2 = f->y1;
    f->y1 = y0;
    return y0;
}

static bool sta_lta_step(StaLtaDetector_t *det, float filtered_sample, float *out_ratio) {
    float energy = filtered_sample * filtered_sample;
    uint32_t idx = det->sample_idx++;
    bool triggered = false;
    float ratio = 1.0f;

    /* Phase 1 (0..10 ms): wait silently while filters settle */
    if (idx < det->settle_samples) {
        if (out_ratio != NULL) *out_ratio = 1.0f;
        return false;
    }

    /* Phase 2 (10..100 ms): measure quiet baseline energy */
    if (idx < det->warmup_samples) {
        det->warmup_sum += energy;
        if (idx == (det->warmup_samples - 1U)) {
            float count = (float)(det->warmup_samples - det->settle_samples);
            float base = det->warmup_sum / count;
            det->sta = base;
            det->lta = base;
            det->noise_floor = (base * 4.0f > 2.0f) ? (base * 4.0f) : 2.0f;
        }
        if (out_ratio != NULL) *out_ratio = 1.0f;
        return false;
    }

    /* Phase 3 (>= 100 ms): armed live STA/LTA detection */
    det->sta += det->alpha_sta * (energy - det->sta);
    bool is_frozen = (det->freeze_until_idx > 0U) && (idx <= det->freeze_until_idx);
    if (!is_frozen) {
        det->lta += det->alpha_lta * (energy - det->lta);
    }

    ratio = det->sta / (det->lta + 1e-6f);

    if (!is_frozen && (ratio > det->ratio_threshold) && (det->sta > det->noise_floor)) {
        det->freeze_until_idx = idx + det->hold_samples;
        triggered = true;
    }

    if (out_ratio != NULL) *out_ratio = ratio;
    return triggered;
}

void taploc_dsp_init(TaplocChannelDsp_t *ch, float fs_hz, float ratio_thresh) {
    if (ch == NULL) return;

    ch->dc_offset = TAPLOC_ADC_MIDPOINT_F;
    biquad_init_hpf(&ch->hpf_100, fs_hz, 100.0f);
    biquad_init_lpf(&ch->lpf_800, fs_hz, 800.0f);
    biquad_init_notch(&ch->notch_50, fs_hz, 50.0f, 5.0f);

    ch->detector.alpha_sta       = 1.0f / (0.001f * fs_hz); /* ~1 ms fast average */
    ch->detector.alpha_lta       = 1.0f / (0.050f * fs_hz); /* ~50 ms slow baseline */
    ch->detector.ratio_threshold = ratio_thresh;
    ch->detector.settle_samples  = (uint32_t)(0.010f * fs_hz);
    ch->detector.warmup_samples  = (uint32_t)(0.100f * fs_hz);
    ch->detector.hold_samples    = (uint32_t)(0.035f * fs_hz);

    taploc_dsp_reset(ch);
}

void taploc_dsp_reset(TaplocChannelDsp_t *ch) {
    if (ch == NULL) return;

    biquad_reset_state(&ch->hpf_100);
    biquad_reset_state(&ch->lpf_800);
    biquad_reset_state(&ch->notch_50);

    ch->detector.sta              = 0.0f;
    ch->detector.lta              = 0.0f;
    ch->detector.noise_floor      = 2.0f;
    ch->detector.warmup_sum       = 0.0f;
    ch->detector.sample_idx       = 0U;
    ch->detector.freeze_until_idx = 0U;
}

float taploc_dsp_filter_only(TaplocChannelDsp_t *ch, float centered_sample) {
    float y1 = biquad_step(&ch->hpf_100, centered_sample);
    float y2 = biquad_step(&ch->lpf_800, y1);
    return biquad_step(&ch->notch_50, y2);
}

bool taploc_dsp_step(TaplocChannelDsp_t *ch,
                     uint16_t raw_adc,
                     float *out_filtered,
                     float *out_ratio) {
    if (ch == NULL) return false;

    /* Step 0: Strip 1.65 V (2048) hardware bias floor */
    float centered = (float)raw_adc - ch->dc_offset;

    /* Stage 1: 3-stage Biquad cascade (100 Hz HPF -> 800 Hz LPF -> 50 Hz Notch) */
    float filtered = taploc_dsp_filter_only(ch, centered);
    if (out_filtered != NULL) *out_filtered = filtered;

    /* Stage 2: Adaptive STA/LTA with warmup and freeze */
    return sta_lta_step(&ch->detector, filtered, out_ratio);
}
