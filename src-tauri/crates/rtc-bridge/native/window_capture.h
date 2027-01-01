#pragma once

#include <stdint.h>
#include <memory>
#include <thread>
#include <windows.h>
#include <sdkddkver.h>

#if defined(NTDDI_WIN10_19H1) && __has_include(<winrt/Windows.Graphics.Capture.h>) && \
    __has_include(<windows.graphics.capture.interop.h>)
#define CDAPP_HAS_WGC
#endif

namespace window_capture {

enum class Delivery { Sent, RetryStartup, Failed };
enum class TextureMode { Shared, Local };
using SendTexture = Delivery (*)(void*, int, int, uint32_t);
using WindowEvent = void (*)(int32_t, int32_t, int32_t, int32_t, int32_t);
using Cleanup = void (*)();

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
    std::shared_ptr<Capture> current;
    std::weak_ptr<Capture> retired;
    std::thread worker;
    TextureMode mode;

public:
    explicit Session(TextureMode mode = TextureMode::Shared);
    ~Session();
    bool start(const Source& source, uint32_t track, int fps, SendTexture send, WindowEvent event);
    void set_rate(int fps);
    bool stop(Cleanup drained = nullptr);
    bool cancelled() const;
    bool active() const { return worker.joinable(); }
    bool draining() const { return current && !active(); }
};

}
