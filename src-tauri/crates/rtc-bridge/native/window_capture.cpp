#define NOMINMAX
#include "window_capture.h"
#include "share_bridge.h"

namespace window_capture {

Source::Source(int32_t kind, uint64_t id, uint32_t pid) {
    if (!id) return;
    if (kind == SHARE_SOURCE_WINDOW) {
        window = reinterpret_cast<HWND>(id);
        owner = pid;
        if (!owner) GetWindowThreadProcessId(window, &owner);
    } else if (kind == SHARE_SOURCE_SCREEN) {
        monitor = reinterpret_cast<HMONITOR>(id);
        MONITORINFOEXW info{};
        info.cbSize = sizeof info;
        if (GetMonitorInfoW(monitor, &info)) wcscpy_s(device, info.szDevice);
    }
}

bool Source::monitor_info(MONITORINFOEXW& info) const {
    info.cbSize = sizeof info;
    return monitor && device[0] && GetMonitorInfoW(monitor, &info) && wcscmp(device, info.szDevice) == 0;
}

bool Source::valid() const {
    if (window) {
        DWORD pid = 0;
        return owner && GetWindowThreadProcessId(window, &pid) && pid == owner;
    }
    MONITORINFOEXW info{};
    return monitor_info(info);
}

}

#ifdef CDAPP_HAS_WGC
#include <roapi.h>
#include <d3d11.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <future>
#include <memory>
#include <thread>

namespace window_capture {

using namespace winrt;
using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::DirectX;
using namespace std::chrono;
using Size = winrt::Windows::Graphics::SizeInt32;
using Access = ::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess;
constexpr auto format = DirectXPixelFormat::B8G8R8A8UIntNormalized;
constexpr int buffers = 3;

void set_interval(GraphicsCaptureSession const& session, int fps) {
#if defined(NTDDI_WIN11_GE)
    try {
        if (auto pace = session.try_as<IGraphicsCaptureSession5>())
            pace.MinUpdateInterval(winrt::Windows::Foundation::TimeSpan{10'000'000 / (3LL * fps)});
    } catch (hresult_error const&) {
    }
#else
    (void)session;
    (void)fps;
#endif
}

struct Session::Capture {
    Source target;
    uint32_t track;
    SendTexture send;
    WindowEvent event;
    std::atomic<int> rate;
    handle cancelled{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    handle timer{CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS)};
    std::promise<bool> ready;
    std::thread worker;
    bool active = false;

    Capture(const Source& source, uint32_t id, int fps, SendTexture output, WindowEvent notify)
        : target(source), track(id), send(output), event(notify), rate(fps) {}

    ~Capture() {
        if (worker.joinable()) {
            SetEvent(cancelled.get());
            worker.join();
        }
    }

    bool wait(steady_clock::time_point until, HANDLE wake = nullptr) const {
        const auto ticks = duration_cast<winrt::Windows::Foundation::TimeSpan>(until - steady_clock::now()).count();
        if (ticks <= 0) return WaitForSingleObject(cancelled.get(), 0) == WAIT_TIMEOUT;
        LARGE_INTEGER period;
        period.QuadPart = -ticks;
        check_bool(SetWaitableTimer(timer.get(), &period, 0, nullptr, nullptr, FALSE));
        const HANDLE events[] = {cancelled.get(), timer.get(), wake};
        const DWORD status = WaitForMultipleObjects(wake ? 3 : 2, events, FALSE, INFINITE);
        check_bool(status != WAIT_FAILED);
        return status != WAIT_OBJECT_0;
    }

    void run() {
        if (!target.valid() || (target.window && IsIconic(target.window)) || !GraphicsCaptureSession::IsSupported()) return;
        auto factory = get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
        GraphicsCaptureItem item{nullptr};
        if (target.window)
            check_hresult(factory->CreateForWindow(target.window, guid_of<GraphicsCaptureItem>(), put_abi(item)));
        else
            check_hresult(factory->CreateForMonitor(target.monitor, guid_of<GraphicsCaptureItem>(), put_abi(item)));
        auto size = item.Size();
        if (size.Width < 2 || size.Height < 2 || !target.valid()) return;
        com_ptr<ID3D11Device> device;
        com_ptr<ID3D11DeviceContext> context;
        check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                       nullptr, 0, D3D11_SDK_VERSION, device.put(), nullptr, context.put()));
        com_ptr<::IInspectable> inspectable;
        check_hresult(CreateDirect3D11DeviceFromDXGIDevice(device.as<IDXGIDevice>().get(), inspectable.put()));
        auto dx = inspectable.as<Direct3D11::IDirect3DDevice>();
        Direct3D11CaptureFramePool pool{nullptr};
        GraphicsCaptureSession session{nullptr};
        int fps = rate.load();
        auto closed = std::make_shared<std::atomic<bool>>(false);
        auto wake = std::make_shared<handle>(CreateEventW(nullptr, FALSE, FALSE, nullptr));
        if (!*wake) return;
        auto start_capture = [&] {
            pool = Direct3D11CaptureFramePool::CreateFreeThreaded(dx, format, buffers, size);
            session = pool.CreateCaptureSession(item);
            set_interval(session, fps);
            pool.FrameArrived([wake](auto const&, auto const&) { SetEvent(wake->get()); });
            session.StartCapture();
        };
        item.Closed([closed, wake](auto const&, auto const&) {
            closed->store(true);
            SetEvent(wake->get());
        });
        start_capture();
        bool paused = false;
        auto next = steady_clock::now();
        auto last_sent = next;
        auto refresh_at = steady_clock::time_point::max();
        std::array<com_ptr<ID3D11Texture2D>, buffers> images{};
        unsigned slot = 0;
        while (wait(next)) {
            if (closed->load() || !target.valid()) {
                if (active) event(SHARE_EV_SOURCE_GONE, 0, 0, 0, 0);
                break;
            }
            bool hidden = target.window && IsIconic(target.window);
            if (hidden != paused) {
                paused = hidden;
                images = {};
                if (active) event(SHARE_EV_PAUSED, hidden, 0, 0, 0);
            }
            if (hidden) {
                next = steady_clock::now() + milliseconds(100);
                continue;
            }
            const auto requested = rate.load();
            if (fps != requested) {
                fps = requested;
                set_interval(session, fps);
            }
            const auto now = steady_clock::now();
            const auto step = nanoseconds(1'000'000'000 / fps);
            if (now >= refresh_at) {
                refresh_at = steady_clock::time_point::max();
                session.Close();
                pool.Close();
                start_capture();
            }
            auto frame = pool.TryGetNextFrame();
            if (!frame && (!images[slot] || now - last_sent < milliseconds(250))) {
                auto until = images[slot] ? last_sent + milliseconds(250) : std::min(refresh_at, now + milliseconds(100));
                if (!wait(until, wake->get())) break;
                continue;
            }
            next = std::max(next + step, now + step * 3 / 5);
            if (frame) {
                for (int i = 1; i < buffers; ++i) {
                    auto newer = pool.TryGetNextFrame();
                    if (!newer) break;
                    frame.Close();
                    frame = std::move(newer);
                }
                auto content = frame.ContentSize();
                if (content.Width < 2 || content.Height < 2) {
                    frame.Close();
                    continue;
                }
                if (size.Width != content.Width || size.Height != content.Height) {
                    frame.Close();
                    images = {};
                    size = content;
                    refresh_at = now + milliseconds(100);
                    pool.Recreate(dx, format, buffers, size);
                    event(SHARE_EV_SIZE_CHANGED, size.Width, size.Height, 0, 0);
                    continue;
                }
                com_ptr<ID3D11Texture2D> source;
                auto view = frame.Surface().as<Access>();
                check_hresult(view->GetInterface(__uuidof(ID3D11Texture2D), source.put_void()));
                D3D11_TEXTURE2D_DESC desc{};
                source->GetDesc(&desc);
                if (desc.Width != static_cast<UINT>(size.Width) || desc.Height != static_cast<UINT>(size.Height)) {
                    frame.Close();
                    continue;
                }
                refresh_at = steady_clock::time_point::max();
                slot = (slot + 1) % buffers;
                auto& image = images[slot];
                if (!image) {
                    desc.Usage = D3D11_USAGE_DEFAULT;
                    desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
                    desc.CPUAccessFlags = 0;
                    desc.MiscFlags = D3D11_RESOURCE_MISC_SHARED;
                    check_hresult(device->CreateTexture2D(&desc, nullptr, image.put()));
                }
                context->CopyResource(image.get(), source.get());
                context->Flush();
                frame.Close();
            }
            const auto result = send(images[slot].get(), size.Width, size.Height, track);
            last_sent = now;
            if (!active && result == Delivery::RetryStartup) continue;
            if (result != Delivery::Sent) {
                if (active) event(SHARE_EV_VIDEO_STATE, 3, SHARE_ERR_CAPTURE, 0, 0);
                break;
            }
            if (!active) {
                active = true;
                ready.set_value(true);
                event(SHARE_EV_FIRST_FRAME, size.Width, size.Height, 0, 0);
            }
        }
        session.Close();
        pool.Close();
    }

    void execute() noexcept {
        const HRESULT init = RoInitialize(RO_INIT_MULTITHREADED);
        if (SUCCEEDED(init)) {
            try {
                run();
            } catch (...) {
                if (active) event(SHARE_EV_VIDEO_STATE, 3, SHARE_ERR_CAPTURE, 0, 0);
            }
            RoUninitialize();
        }
        if (!active) ready.set_value(false);
    }
};

bool Session::start(const Source& source, uint32_t track, int fps, SendTexture send, WindowEvent event) {
    if (current || !source.valid() || fps <= 0 || fps > 120) return false;
    try {
        auto capture = std::make_unique<Capture>(source, track, fps, send, event);
        if (!capture->timer || !capture->cancelled) return false;
        auto ready = capture->ready.get_future();
        capture->worker = std::thread(&Capture::execute, capture.get());
        if (ready.wait_for(seconds(2)) != std::future_status::ready || !ready.get()) return false;
        current = std::move(capture);
        return true;
    } catch (...) {
        return false;
    }
}

void Session::set_rate(int fps) {
    if (current && fps > 0 && fps <= 120) current->rate.store(fps);
}

}
#else
namespace window_capture {

struct Session::Capture {};
bool Session::start(const Source&, uint32_t, int, SendTexture, WindowEvent) { return false; }
void Session::set_rate(int) {}

}
#endif

namespace window_capture {

Session::Session() = default;
Session::~Session() = default;

void Session::stop() {
    current.reset();
}

}
