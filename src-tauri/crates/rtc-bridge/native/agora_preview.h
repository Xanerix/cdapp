#pragma once

#include <chrono>
#include <cstdint>

namespace agora_internal {

class PreviewPacer {
    using Clock = std::chrono::steady_clock;
    static constexpr int64_t fps = 30;
    static constexpr int64_t unit = 1'000'000;
    Clock::time_point last{};
    int64_t credit = 0;
    bool started = false;

public:
    bool allow(Clock::time_point now) {
        const auto gap = std::chrono::duration_cast<std::chrono::microseconds>(now - last).count();
        if (!started || gap >= (2 * unit + fps - 1) / fps) {
            credit = unit / 4;
        } else {
            if (gap <= 0) return false;
            const auto elapsed = gap * fps;
            const auto left = credit + elapsed - unit;
            if (elapsed < 2 * unit / 5 || left < 0) return false;
            constexpr auto limit = 9 * unit / 10;
            credit = left < limit ? left : limit;
        }
        last = now;
        started = true;
        return true;
    }
};

}
