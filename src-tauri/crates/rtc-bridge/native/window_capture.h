#pragma once

#include <stdint.h>
#include <memory>

namespace window_capture {

enum class Delivery { Sent, RetryStartup, Failed };
using SendTexture = Delivery (*)(void*, int, int, uint32_t);
using WindowEvent = void (*)(int32_t, int32_t, int32_t, int32_t, int32_t);

class Session {
    struct Capture;
    std::unique_ptr<Capture> current;

public:
    Session();
    ~Session();
    bool start(uint64_t source, uint32_t owner, uint32_t track, int fps, SendTexture send, WindowEvent event);
    void set_rate(int fps);
    void stop();
    bool active() const { return current != nullptr; }
};

}
