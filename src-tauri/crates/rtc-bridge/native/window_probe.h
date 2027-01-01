#pragma once

#include <d3d11.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <chrono>
#include <cstring>

namespace window_capture {

class FrameCadence {
    using Clock = std::chrono::steady_clock;
    Clock::time_point since{};
    Clock::duration longest{};
    std::chrono::seconds period{5};
    int fresh = 0;
    int repeated = 0;

public:
    template<class Report>
    void submitted(Clock::time_point now, Clock::duration gap, bool reused, Report report) {
        if (since == Clock::time_point{}) {
            since = now;
            return;
        }
        if (reused) ++repeated;
        else ++fresh;
        if (gap > longest) longest = gap;
        if (now - since < period) return;
        using namespace std::chrono;
        report(static_cast<int>(duration_cast<milliseconds>(now - since).count()), fresh, repeated,
               static_cast<int>(duration_cast<milliseconds>(longest).count()));
        since = now;
        period = seconds(30);
        longest = {};
        fresh = repeated = 0;
    }
};

class FrameProbe {
    using Clock = std::chrono::steady_clock;
    using Pool = winrt::Windows::Graphics::Capture::Direct3D11CaptureFramePool;
    using Item = winrt::Windows::Graphics::Capture::GraphicsCaptureItem;
    using Device = winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
    using Size = winrt::Windows::Graphics::SizeInt32;
    using Surface = ::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess;
    Pool pool{nullptr};
    winrt::Windows::Graphics::Capture::GraphicsCaptureSession session{nullptr};
    Clock::time_point due;
    Clock::time_point expires;

    static bool different(ID3D11Texture2D* cached, ID3D11Texture2D* fresh) {
        D3D11_TEXTURE2D_DESC desc{}, sample{};
        cached->GetDesc(&desc);
        fresh->GetDesc(&sample);
        if (desc.Width != sample.Width || desc.Height != sample.Height || desc.Format != sample.Format) return false;
        winrt::com_ptr<ID3D11Device> device;
        cached->GetDevice(device.put());
        winrt::com_ptr<ID3D11DeviceContext> context;
        device->GetImmediateContext(context.put());
        constexpr UINT rows = 16;
        sample.Height = rows * 2;
        sample.BindFlags = 0;
        sample.MiscFlags = 0;
        sample.Usage = D3D11_USAGE_STAGING;
        sample.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        winrt::com_ptr<ID3D11Texture2D> staging;
        winrt::check_hresult(device->CreateTexture2D(&sample, nullptr, staging.put()));
        for (UINT i = 0; i < rows; ++i) {
            const UINT y = (i * 2 + 1) * desc.Height / (rows * 2);
            D3D11_BOX box{0, y, 0, desc.Width, y + 1, 1};
            context->CopySubresourceRegion(staging.get(), 0, 0, i, 0, cached, 0, &box);
            context->CopySubresourceRegion(staging.get(), 0, 0, rows + i, 0, fresh, 0, &box);
        }
        D3D11_MAPPED_SUBRESOURCE data{};
        winrt::check_hresult(context->Map(staging.get(), 0, D3D11_MAP_READ, 0, &data));
        auto* line = static_cast<const uint8_t*>(data.pData);
        bool changed = false;
        for (UINT i = 0; i < rows && !changed; ++i, line += data.RowPitch)
            changed = std::memcmp(line, line + rows * data.RowPitch, desc.Width * 4) != 0;
        context->Unmap(staging.get(), 0);
        return changed;
    }

    void close() noexcept {
        try {
            if (session) session.Close();
            if (pool) pool.Close();
        } catch (winrt::hresult_error const&) {
        }
        session = nullptr;
        pool = nullptr;
    }

public:
    ~FrameProbe() { close(); }

    void reset(Clock::time_point now) {
        if (pool) close();
        due = now + std::chrono::seconds(5);
    }

    bool changed(Clock::time_point now, const Device& device, const Item& item, Size size, ID3D11Texture2D* cached) {
        if (now < due) return false;
        bool changed = false;
        try {
            if (!pool) {
                using Format = winrt::Windows::Graphics::DirectX::DirectXPixelFormat;
                pool = Pool::CreateFreeThreaded(device, Format::B8G8R8A8UIntNormalized, 1, size);
                session = pool.CreateCaptureSession(item);
                session.StartCapture();
                expires = now + std::chrono::seconds(1);
                return false;
            }
            auto frame = pool.TryGetNextFrame();
            if (!frame && now < expires) return false;
            if (frame) {
                const auto content = frame.ContentSize();
                if (content.Width > 1 && content.Height > 1) {
                    winrt::com_ptr<ID3D11Texture2D> texture;
                    winrt::check_hresult(frame.Surface().as<Surface>()->GetInterface(__uuidof(ID3D11Texture2D), texture.put_void()));
                    changed = size.Width != content.Width || size.Height != content.Height || different(cached, texture.get());
                }
                frame.Close();
            }
        } catch (winrt::hresult_error const&) {
        }
        close();
        due = now + std::chrono::seconds(15);
        return changed;
    }
};

}
