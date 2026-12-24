// Host test of the actual firmware motion code. No SDK, hardware or network.
#include "../src/main/boards/arm/speech_motion.h"
#include <cassert>
#include <cmath>
#include <cstdio>
#include <initializer_list>

int main() {
    SpeechMotion s;
    const float dt = 0.002f;
    int count = 0;
    float peak = 0, peakBob = 0, left = 0, right = 0;
    int64_t last = 0;
    for (int ms = 0; ms <= 16000; ms += 2) {
        const int64_t now = int64_t(ms) * 1000;
        const float prevNod = s.nod, prevTilt = s.tilt;
        if (ms % 60 == 0) {
            const bool voice = ms >= 1200 && ms <= 14520;
            const bool accent = ms % 300 == 0;
            if (s.frame(now, voice ? (accent ? 0.11f : 0.025f) : 0.0f, accent)) {
                assert(voice && (!last || now - last >= 900000));
                last = now;
                ++count;
            }
        }
        s.update(now, dt, true);
        assert(std::fabs(s.nod - prevNod) <= dt * 60.0f + 1e-5f);
        assert(std::fabs(s.tilt - prevTilt) <= dt * 40.0f + 1e-5f);
        assert(s.nod >= 0.0f && s.nod <= 11.0f && std::fabs(s.tilt) <= 7.0f);
        assert(std::fabs(s.bob - s.nod * 0.45f) < 1e-4f && s.bob >= 0.0f && s.bob <= 4.95f);
        if (ms < 1200 || ms >= 15000) assert(s.nod == 0 && s.tilt == 0 && s.bob == 0);
        if (ms < 3900) assert(s.tilt == 0);
        if (ms == 1460) assert(s.nod > 10.8f);
        peak = std::fmax(peak, s.nod);
        peakBob = std::fmax(peakBob, s.bob);
        left = std::fmax(left, s.tilt);
        right = std::fmin(right, s.tilt);
    }
    assert(count == 15 && std::fabs(peak - 11.0f) < 0.01f && std::fabs(peakBob - 4.95f) < 0.01f &&
           left > 6.99f && right < -6.99f);
    // Disable at different phases, including both gesture peaks. No stale replay after re-enable.
    for (int stop : {160, 220, 3800, 4080, 4500}) {
        SpeechMotion a;
        for (int ms = 0; ms <= stop + 1000; ms += 2) {
            const auto now = int64_t(ms + 1) * 1000;
            if (ms < stop && ms % 60 == 0) a.frame(now, 0.11f, true);
            a.update(now, dt, ms < stop || ms >= stop + 200);
            if (ms >= stop + 220) assert(a.nod == 0 && a.tilt == 0 && a.bob == 0);
        }
    }
    // 5c startup joint position, near either end, outside range and zero added command.
    assert(SpeechMotion::bounded(-72.7f, 11.0f, -73.8f, 66.8f) == 11.0f);
    assert(SpeechMotion::bounded(66.7f, 11.0f, -73.8f, 66.8f) == 0.0f);
    assert(SpeechMotion::bounded(-84.0f, 2.0f, -83.4f, 83.4f) == 0.0f);
    for (int i = -830; i <= 830; ++i) {
        const float base = i * 0.1f;
        for (float requested : {-7.0f, 0.0f, 7.0f, 11.0f}) {
            const float applied = SpeechMotion::bounded(base, requested, -83.5f, 83.5f);
            assert(applied * requested >= 0 && std::fabs(applied) <= std::fabs(requested));
            assert(std::fabs(base + applied) <= 83.0001f);
        }
    }
    std::printf("PASS beats=%d nod=%.1f bob=%.2f tilt=[%.1f,%.1f] interrupts=5 bounds=6644\n",
                count, peak, peakBob, right, left);
}
