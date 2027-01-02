/*
 * TapLoc Day 3 Verification Suite (OnlineGDB / gcc compatible)
 * Tests:
 *   1. 50 Hz Mains Hum Rejection (>= 30 dB below 300 Hz passband)
 *   2. Warm-up + Quiet Baseline Immunity (0 false alarms across 120 ms hum+noise)
 *   3. Multi-Channel Knock Detection at (20, 15) cm using realistic 12-bit [0..4095] ADC
 *   4. Loud-Room Noise Adaptation (4x louder background still detects knock cleanly)
 *
 * OnlineGDB Multi-File Tip:
 *   Add tabs named "taploc_dsp.h" and "taploc_dsp.c", paste this file into "main.c",
 *   and press Run!
 */

#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include "taploc_dsp.h"

#define FS_HZ         25000.0f
#define TS_S          (1.0f / FS_HZ)
#define PI_F          3.14159265f
#define TOTAL_STEPS   3400U   /* 136 ms: 110 ms quiet pre-fill + knock burst */
#define KNOCK_START_S 0.110f

/* Tiny deterministic LCG pseudo-random helper for repeatable white noise */
static float next_noise(uint32_t *state, float std_amp) {
    *state = (*state * 1664525U) + 1013904223U;
    float u = (float)((*state >> 16) & 0xFFFFU) / 32768.0f - 1.0f; /* -1..+1 */
    return u * std_amp;
}

static uint16_t clamp_adc12(float v) {
    int32_t iv = (int32_t)(v + 0.5f);
    if (iv < 0) return 0U;
    if (iv > 4095) return 4095U;
    return (uint16_t)iv;
}

static float measure_sine_rms(float freq_hz) {
    TaplocChannelDsp_t ch;
    taploc_dsp_init(&ch, FS_HZ, 4.0f);

    float sum_sq = 0.0f;
    uint32_t count = 0U;
    for (uint32_t n = 0U; n < 5000U; n++) {
        float x = 300.0f * sinf(2.0f * PI_F * freq_hz * ((float)n * TS_S));
        float y = taploc_dsp_filter_only(&ch, x);
        if (n >= 2500U) { /* measure steady-state after 100 ms */
            sum_sq += y * y;
            count++;
        }
    }
    return sqrtf(sum_sq / (float)count);
}

int main(void) {
    printf("=== TapLoc Day 3 Portable C DSP Verification ===\n\n");

    /* 1. 50 Hz Rejection vs 300 Hz Passband */
    float rms50  = measure_sine_rms(50.0f);
    float rms300 = measure_sine_rms(300.0f);
    float rej_db = 20.0f * log10f(rms300 / (rms50 + 1e-9f));
    printf("[Test 1] 300 Hz RMS = %.2f | 50 Hz RMS = %.4f | Rejection = %.1f dB (%s)\n",
           rms300, rms50, rej_db, (rej_db >= 30.0f) ? "PASS" : "FAIL");

    /* 2 & 3. Simulate 4 Corner Piezos for a knock at (20, 15) cm */
    const float sensors[4][2] = {{0.0f, 0.0f}, {100.0f, 0.0f}, {0.0f, 100.0f}, {100.0f, 100.0f}};
    const float freqs[4]      = {260.0f, 440.0f, 660.0f, 920.0f};
    const float weights[4]    = {0.25f, 0.40f, 0.22f, 0.13f};
    const float v_nom         = 40000.0f; /* 400 m/s wood */

    TaplocChannelDsp_t dsp[4];
    uint32_t trig_count[4] = {0, 0, 0, 0};
    int32_t  first_trig[4] = {-1, -1, -1, -1};
    float    peak_ratio[4] = {0.0f, 0.0f, 0.0f, 0.0f};
    uint32_t rng = 123456789U;

    for (uint32_t c = 0U; c < 4U; c++) {
        taploc_dsp_init(&dsp[c], FS_HZ, 4.0f);
    }

    for (uint32_t n = 0U; n < TOTAL_STEPS; n++) {
        for (uint32_t c = 0U; c < 4U; c++) {
            float dx = 20.0f - sensors[c][0];
            float dy = 15.0f - sensors[c][1];
            float dist = sqrtf(dx * dx + dy * dy);
            float t_s = ((float)n * 40e-6f) + ((float)c * 10e-6f); /* 10 us MUX scan skew */

            float d_safe = (dist > 4.0f) ? dist : 4.0f;
            float d_damp = (d_safe > 25.0f) ? (d_safe - 25.0f) : 0.0f;
            float env = 2400.0f * sqrtf(25.0f / d_safe) * expf(-0.012f * d_damp);
            float wave = 0.0f;
            for (uint32_t m = 0U; m < 4U; m++) {
                float vf = v_nom * sqrtf(freqs[m] / 440.0f);
                float tau = t_s - (KNOCK_START_S + dist / vf);
                if (tau >= 0.0f) {
                    float rise = 1.0f - expf(-tau / 0.00018f);
                    wave += env * weights[m] * rise * expf(-tau / 0.006f) * sinf(2.0f * PI_F * freqs[m] * tau);
                }
            }
            wave += 24.0f * sinf(2.0f * PI_F * 50.0f * t_s + 0.7f * (float)c) + next_noise(&rng, 14.0f);
            uint16_t adc = clamp_adc12(2048.0f + wave);

            float y_clean = 0.0f, ratio = 0.0f;
            if (taploc_dsp_step(&dsp[c], adc, &y_clean, &ratio)) {
                trig_count[c]++;
                if (first_trig[c] < 0) first_trig[c] = (int32_t)n;
            }
            if (ratio > peak_ratio[c]) peak_ratio[c] = ratio;
        }
    }

    printf("\n[Test 2 & 3] 4-Channel (20, 15) cm Knock Capture (Expected order: CH0 < CH1 < CH2 < CH3):\n");
    bool all_once = true;
    for (uint32_t c = 0U; c < 4U; c++) {
        printf("  CH%u: first_trig=%d (%.2f ms) | triggers=%u | peak_ratio=%.1f\n",
               c, first_trig[c], (float)first_trig[c] * 0.04f, trig_count[c], peak_ratio[c]);
        if (trig_count[c] != 1U) all_once = false;
    }
    bool order_ok = (first_trig[0] >= 2750) && (first_trig[0] < first_trig[1]) &&
                    (first_trig[1] <= first_trig[2]) && (first_trig[2] < first_trig[3]);
    printf("  Result: 1-shot freeze = %s | Arrival order = %s\n",
           all_once ? "PASS" : "FAIL", order_ok ? "PASS" : "FAIL");

    /* 4. Noisy-Room Adaptation Check (4x stronger 50 Hz hum + noise, knock at 120 ms) */
    taploc_dsp_reset(&dsp[0]);
    uint32_t pre_false = 0U, knock_hits = 0U;
    for (uint32_t n = 0U; n < 3400U; n++) {
        float t_s = (float)n * TS_S;
        float wave = 95.0f * sinf(2.0f * PI_F * 50.0f * t_s) + next_noise(&rng, 40.0f);
        float tau = t_s - 0.120f;
        if (tau >= 0.0f) {
            wave += 500.0f * expf(-tau / 0.006f) * sinf(2.0f * PI_F * 350.0f * tau);
        }
        uint16_t adc = clamp_adc12(2048.0f + wave);
        if (taploc_dsp_step(&dsp[0], adc, NULL, NULL)) {
            if (n < 3000U) pre_false++;
            else knock_hits++;
        }
    }
    printf("\n[Test 4] Loud Room (4x hum+noise): false_before_knock=%u | knock_hits=%u (%s)\n",
           pre_false, knock_hits, (pre_false == 0U && knock_hits == 1U) ? "PASS" : "FAIL");

    return 0;
}
