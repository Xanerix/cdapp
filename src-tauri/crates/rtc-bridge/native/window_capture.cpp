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
#include "window_probe.h"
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
#include <mutex>
#include <thread>
#include <utility>

namespace window_capture {

using namespace winrt;
using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::DirectX;
using namespace std::chrono;
using Size = winrt::Windows::Graphics::SizeInt32;
using Access = ::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess;
constexpr auto format = DirectXPixelFormat::B8G8R8A8UIntNormalized;
constexpr int buffers = 3;
constexpr auto startup = seconds(5);
constexpr auto quiet_limit = seconds(5);
constexpr DWORD stop_wait_ms = 250;
enum Phase { Platform = 1, SourceItem, Device, Starting, FirstFrame, Texture, Submit, Previous };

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

class Endpoint {
    std::mutex lock;
    bool closed = false;
    bool busy = false;
    Cleanup drained = nullptr;

    void leave() {
        Cleanup finish;
        {
            std::lock_guard guard(lock);
            busy = false;
            finish = std::exchange(drained, nullptr);
        }
        if (finish) finish();
    }

public:
    template<class Action>
    bool invoke(Action action) {
        {
            std::lock_guard guard(lock);
            if (closed) return false;
            busy = true;
        }
        try {
            action();
        } catch (...) {
            leave();
            throw;
        }
        leave();
        return true;
    }

    void close() {
        std::lock_guard guard(lock);
        closed = true;
    }

    bool idle(Cleanup finish) {
        std::lock_guard guard(lock);
        if (busy && finish) drained = finish;
        return !busy;
    }
};

struct Session::Capture {
    Source target;
    TextureMode mode;
    uint32_t track;
    SendTexture send;
    WindowEvent notify;
    Endpoint endpoint;
    std::atomic<Phase> phase{Platform};
    std::atomic<HRESULT> error{S_OK};
    std::atomic<int> rate;
    handle cancelled{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    handle timer{CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS)};
    std::promise<bool> ready;
    bool active = false;

    Capture(const Source& source, TextureMode texture, uint32_t id, int fps, SendTexture output, WindowEvent callback)
        : target(source), mode(texture), track(id), send(output), notify(callback), rate(fps) {}

    void event(int kind, int a = 0, int b = 0, int c = 0, int d = 0) {
        endpoint.invoke([&] { notify(kind, a, b, c, d); });
    }

    bool stopping() const {
        return WaitForSingleObject(cancelled.get(), 0) != WAIT_TIMEOUT;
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
        if (stopping()) return;
        if (!GraphicsCaptureSession::IsSupported()) throw_hresult(E_NOTIMPL);
        phase = SourceItem;
        if (!target.valid() || (target.window && IsIconic(target.window))) throw_hresult(E_HANDLE);
        auto factory = get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
        GraphicsCaptureItem item{nullptr};
        if (target.window)
            check_hresult(factory->CreateForWindow(target.window, guid_of<GraphicsCaptureItem>(), put_abi(item)));
        else
            check_hresult(factory->CreateForMonitor(target.monitor, guid_of<GraphicsCaptureItem>(), put_abi(item)));
        auto size = item.Size();
        if (stopping()) return;
        if (size.Width < 2 || size.Height < 2 || !target.valid()) throw_hresult(E_INVALIDARG);
        phase = Device;
        com_ptr<ID3D11Device> device;
        com_ptr<ID3D11DeviceContext> context;
        check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                       nullptr, 0, D3D11_SDK_VERSION, device.put(), nullptr, context.put()));
        if (stopping()) return;
        com_ptr<::IInspectable> inspectable;
        check_hresult(CreateDirect3D11DeviceFromDXGIDevice(device.as<IDXGIDevice>().get(), inspectable.put()));
        auto dx = inspectable.as<Direct3D11::IDirect3DDevice>();
        Direct3D11CaptureFramePool pool{nullptr};
        GraphicsCaptureSession session{nullptr};
        int fps = rate.load();
        auto closed = std::make_shared<std::atomic<bool>>(false);
        auto wake = std::make_shared<handle>(CreateEventW(nullptr, FALSE, FALSE, nullptr));
        check_bool(static_cast<bool>(*wake));
        auto start_capture = [&] {
            phase = Starting;
            pool = Direct3D11CaptureFramePool::CreateFreeThreaded(dx, format, buffers, size);
            session = pool.CreateCaptureSession(item);
            set_interval(session, fps);
            pool.FrameArrived([wake](auto const&, auto const&) { SetEvent(wake->get()); });
            if (stopping()) throw_hresult(E_ABORT);
            session.StartCapture();
            phase = FirstFrame;
        };
        item.Closed([closed, wake](auto const&, auto const&) {
            closed->store(true);
            SetEvent(wake->get());
        });
        start_capture();
        bool paused = false;
        auto next = steady_clock::now();
        auto last_sent = next;
        auto last_fresh = next;
        auto report_at = next;
        bool restarting = false;
        bool invalid = false;
        FrameCadence cadence;
        FrameProbe probe;
        probe.reset(next);
        auto refresh_at = steady_clock::time_point::max();
        std::array<com_ptr<ID3D11Texture2D>, buffers> images{};
        unsigned slot = 0;
        Direct3D11CaptureFrame retained{nullptr};
        auto clear_images = [&] {
            images = {};
            if (retained) {
                retained.Close();
                retained = nullptr;
            }
        };
        while (wait(next)) {
            if (closed->load() || !target.valid()) {
                if (active) event(SHARE_EV_SOURCE_GONE, 0, 0, 0, 0);
                break;
            }
            bool hidden = target.window && IsIconic(target.window);
            if (hidden != paused) {
                paused = hidden;
                cadence = {};
                clear_images();
                last_fresh = last_sent = steady_clock::now();
                probe.reset(last_fresh);
                refresh_at = steady_clock::time_point::max();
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
            if (active && (!frame || invalid) && now - last_fresh >= quiet_limit) {
                check_hresult(device->GetDeviceRemovedReason());
                const auto cached = images[slot].get();
                if (!cached || invalid || probe.changed(now, dx, item, size, cached)) {
                    if (frame) frame.Close();
                    if (restarting) {
                        event(SHARE_EV_VIDEO_STATE, 3, SHARE_ERR_CAPTURE);
                        break;
                    }
                    event(SHARE_EV_CAPTURE_RESTART, static_cast<int>(duration_cast<milliseconds>(now - last_fresh).count()),
                          invalid ? 3 : (cached ? 1 : 2));
                    clear_images();
                    refresh_at = now;
                    last_fresh = now;
                    restarting = true;
                    invalid = false;
                    probe.reset(now);
                    continue;
                }
            }
            if (!frame && (!images[slot] || now - last_sent < milliseconds(250))) {
                auto until = images[slot] ? last_sent + milliseconds(250) : std::min(refresh_at, now + milliseconds(100));
                if (!wait(until, wake->get())) break;
                continue;
            }
            next = std::max(next + step, now + step * 3 / 5);
            const bool reused = !frame;
            if (frame) {
                phase = Texture;
                for (int i = 1; i < buffers; ++i) {
                    auto newer = pool.TryGetNextFrame();
                    if (!newer) break;
                    frame.Close();
                    frame = std::move(newer);
                }
                auto content = frame.ContentSize();
                if (content.Width < 2 || content.Height < 2) {
                    invalid = true;
                    frame.Close();
                    continue;
                }
                if (size.Width != content.Width || size.Height != content.Height) {
                    frame.Close();
                    clear_images();
                    size = content;
                    last_fresh = now;
                    probe.reset(now);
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
                    invalid = true;
                    frame.Close();
                    continue;
                }
                refresh_at = steady_clock::time_point::max();
                last_fresh = now;
                probe.reset(now);
                restarting = invalid = false;
                if (mode == TextureMode::Local) {
                    clear_images();
                    images[slot] = std::move(source);
                    retained = std::move(frame);
                } else {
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
            }
            phase = Submit;
            Delivery result{};
            const auto before = steady_clock::now();
            if (!endpoint.invoke([&] { result = send(images[slot].get(), size.Width, size.Height, track); }) || stopping()) break;
            const auto cost = steady_clock::now() - before;
            const auto gap = before - last_sent;
            if (active && before >= report_at && (gap >= milliseconds(350) || cost >= milliseconds(100))) {
                event(SHARE_EV_CAPTURE_DELAY, static_cast<int>(duration_cast<milliseconds>(gap).count()),
                      static_cast<int>(duration_cast<milliseconds>(cost).count()), reused);
                report_at = before + seconds(30);
            }
            last_sent = before;
            if (!active && result == Delivery::RetryStartup) continue;
            if (result != Delivery::Sent) {
                check_hresult(device->GetDeviceRemovedReason());
                if (active) event(SHARE_EV_VIDEO_STATE, 3, SHARE_ERR_CAPTURE, 0, 0);
                break;
            }
            cadence.submitted(before, gap, reused, [&](int elapsed, int fresh, int repeated, int longest) {
                event(SHARE_EV_CAPTURE_STATS, elapsed, fresh, repeated, longest);
            });
            if (!active) {
                active = true;
                ready.set_value(true);
                event(SHARE_EV_FIRST_FRAME, size.Width, size.Height, 0, 0);
            }
        }
        clear_images();
        session.Close();
        pool.Close();
    }

    void recover_device() {
        try {
            run();
        } catch (hresult_error const& e) {
            const HRESULT hr = e.code();
            if (!active || stopping() || (hr != DXGI_ERROR_DEVICE_REMOVED && hr != DXGI_ERROR_DEVICE_RESET &&
                                           hr != DXGI_ERROR_DEVICE_HUNG && hr != DXGI_ERROR_DRIVER_INTERNAL_ERROR)) throw;
            event(SHARE_EV_CAPTURE_RESTART, 0, 4, hr);
            run();
        }
    }

    void execute() noexcept {
        const HRESULT init = RoInitialize(RO_INIT_MULTITHREADED);
        if (SUCCEEDED(init)) {
            try {
                recover_device();
            } catch (hresult_error const& e) {
                error = e.code().value;
                if (active) event(SHARE_EV_VIDEO_STATE, 3, SHARE_ERR_CAPTURE);
            } catch (...) {
                error = winrt::to_hresult().value;
                if (active) event(SHARE_EV_VIDEO_STATE, 3, SHARE_ERR_CAPTURE, 0, 0);
            }
            RoUninitialize();
        } else error = init;
        if (!active) ready.set_value(false);
    }
};

bool Session::start(const Source& source, uint32_t track, int fps, SendTexture send, WindowEvent event) {
    if (current || !source.valid() || fps <= 0 || fps > 120 || !send || !event) return false;
    if (!retired.expired()) {
        event(SHARE_EV_CAPTURE_FAILURE, Previous, 0, 0, 0);
        return false;
    }
    const auto begin = steady_clock::now();
    bool timeout = false;
    try {
        current = std::make_shared<Capture>(source, mode, track, fps, send, event);
        if (current->timer && current->cancelled) {
            auto ready = current->ready.get_future();
            worker = std::thread(&Capture::execute, current);
            timeout = ready.wait_until(begin + startup) != std::future_status::ready;
            if (!timeout && ready.get()) return true;
        } else current->error = HRESULT_FROM_WIN32(GetLastError());
    } catch (...) {
        if (current) current->error = winrt::to_hresult().value;
    }
    const int stage = current ? current->phase.load() : Platform;
    const int hr = current ? current->error.load() : E_OUTOFMEMORY;
    const int elapsed = static_cast<int>(duration_cast<milliseconds>(steady_clock::now() - begin).count());
    const bool idle = stop();
    event(SHARE_EV_CAPTURE_FAILURE, stage, hr, timeout ? (idle ? 1 : 2) : 0, elapsed);
    return false;
}

bool Session::stop(Cleanup drained) {
    if (!current) return true;
    if (worker.joinable()) {
        current->endpoint.close();
        SetEvent(current->cancelled.get());
        if (WaitForSingleObject(worker.native_handle(), stop_wait_ms) == WAIT_OBJECT_0) worker.join();
        else worker.detach();
    }
    if (!current->endpoint.idle(drained)) return false;
    retired = current;
    current.reset();
    return true;
}

void Session::set_rate(int fps) {
    if (current && fps > 0 && fps <= 120) current->rate.store(fps);
}

bool Session::cancelled() const {
    return !current || current->stopping();
}

}
#else
namespace window_capture {

struct Session::Capture {};
bool Session::start(const Source&, uint32_t, int, SendTexture, WindowEvent) { return false; }
bool Session::stop(Cleanup) { return true; }
void Session::set_rate(int) {}
bool Session::cancelled() const { return true; }

}
#endif

namespace window_capture {

Session::Session(TextureMode texture) : mode(texture) {}
Session::~Session() { stop(); }

}
