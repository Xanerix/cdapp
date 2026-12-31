#pragma once

#include <stdint.h>
#include <memory>
#include <windows.h>
#include <sdkddkver.h>

#if defined(NTDDI_WIN10_19H1) && __has_include(<winrt/Windows.Graphics.Capture.h>) && \
    __has_include(<windows.graphics.capture.interop.h>)
#define CDAPP_HAS_WGC
#endif

namespace window_capture {

enum class Delivery { Sent, RetryStartup, Failed };
using SendTexture = Delivery (*)(void*, int, int, uint32_t);
using WindowEvent = void (*)(int32_t, int32_t, int32_t, int32_t, int32_t);

struct Source {
    HWND window = nullptr;
    HMONITOR monitor = nullptr;
    DWORD owner = 0;
    wchar_t device[CCHDEVICENAME]{};

    Source(int32_t kind, uint64_t id, uint32_t pid);
    bool valid() const;
    bool monitor_info(MONITORINFOEXW& info) const;
};

class Session {
    struct Capture;
    std::unique_ptr<Capture> current;

public:
    Session();
    ~Session();
    bool start(const Source& source, uint32_t track, int fps, SendTexture send, WindowEvent event);
    void set_rate(int fps);
    void stop();
    bool active() const { return current != nullptr; }
};

}
