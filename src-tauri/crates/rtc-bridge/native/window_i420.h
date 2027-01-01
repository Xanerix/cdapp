#pragma once

#include <d3d11.h>
#include <winrt/base.h>
#include <algorithm>
#include <array>
#include <cstring>
#include <memory>
#include <mutex>
#include <utility>
#if defined(_M_X64) || defined(__SSE2__)
#include <emmintrin.h>
#endif

namespace window_capture {

class PixelCache {
    using Buffer = std::unique_ptr<uint8_t[]>;
    std::mutex mutex;
    std::array<Buffer, 2> spare;
    size_t count = 0;

public:
    const int width;
    const int height;

    PixelCache(int w, int h) : width(w), height(h) {}

    Buffer take() {
        std::lock_guard guard(mutex);
        if (!count) return {};
        return std::move(spare[--count]);
    }

    void put(Buffer pixels) {
        std::lock_guard guard(mutex);
        if (count < spare.size()) spare[count++] = std::move(pixels);
    }
};

struct PlanarFrame {
    int width;
    int height;
    std::unique_ptr<uint8_t[]> data;

    explicit PlanarFrame(const std::shared_ptr<PixelCache>& pool)
        : width(pool->width), height(pool->height), data(pool->take()), cache(pool) {
        if (!data) data = std::make_unique_for_overwrite<uint8_t[]>(width * height * 3 / 2);
    }
    PlanarFrame(PlanarFrame&&) noexcept = default;
    ~PlanarFrame() {
        if (data) cache->put(std::move(data));
    }

private:
    std::shared_ptr<PixelCache> cache;
};

class I420Converter {
    winrt::com_ptr<ID3D11Device> owner;
    winrt::com_ptr<ID3D11VideoDevice> video;
    winrt::com_ptr<ID3D11VideoContext> stream;
    winrt::com_ptr<ID3D11DeviceContext> context;
    winrt::com_ptr<ID3D11VideoProcessorEnumerator> formats;
    winrt::com_ptr<ID3D11VideoProcessor> processor;
    winrt::com_ptr<ID3D11Texture2D> output, staging, fallback;
    winrt::com_ptr<ID3D11VideoProcessorOutputView> target;
    std::shared_ptr<PixelCache> cache;
    int sw = 0, sh = 0, width = 0, height = 0;

    void configure(ID3D11Texture2D* texture, int w, int h, int dw, int dh) {
        using winrt::check_hresult;
        winrt::com_ptr<ID3D11Device> device;
        texture->GetDevice(device.put());
        device->GetImmediateContext(context.put());
        video = device.as<ID3D11VideoDevice>();
        stream = context.as<ID3D11VideoContext>();

        D3D11_VIDEO_PROCESSOR_CONTENT_DESC content{};
        content.InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE;
        content.InputFrameRate = content.OutputFrameRate = {60, 1};
        content.InputWidth = sw = w;
        content.InputHeight = sh = h;
        content.OutputWidth = width = dw;
        content.OutputHeight = height = dh;
        content.Usage = D3D11_VIDEO_USAGE_OPTIMAL_SPEED;
        check_hresult(video->CreateVideoProcessorEnumerator(&content, formats.put()));
        check_hresult(video->CreateVideoProcessor(formats.get(), 0, processor.put()));
        stream->VideoProcessorSetStreamAutoProcessingMode(processor.get(), 0, FALSE);
        D3D11_VIDEO_PROCESSOR_COLOR_SPACE color{};
        color.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255;
        stream->VideoProcessorSetStreamColorSpace(processor.get(), 0, &color);
        color.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235;
        stream->VideoProcessorSetOutputColorSpace(processor.get(), &color);

        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = width;
        desc.Height = height;
        desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
        desc.Format = DXGI_FORMAT_NV12;
        desc.BindFlags = D3D11_BIND_RENDER_TARGET;
        check_hresult(device->CreateTexture2D(&desc, nullptr, output.put()));
        desc.BindFlags = 0;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        check_hresult(device->CreateTexture2D(&desc, nullptr, staging.put()));
        D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC target_desc{};
        target_desc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
        check_hresult(video->CreateVideoProcessorOutputView(output.get(), formats.get(), &target_desc, target.put()));
        cache = std::make_shared<PixelCache>(width, height);
    }

    HRESULT blit(ID3D11Texture2D* texture) {
        D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC desc{};
        desc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
        winrt::com_ptr<ID3D11VideoProcessorInputView> view;
        const auto hr = video->CreateVideoProcessorInputView(texture, formats.get(), &desc, view.put());
        if (FAILED(hr)) return hr;
        D3D11_VIDEO_PROCESSOR_STREAM input{};
        input.Enable = TRUE;
        input.pInputSurface = view.get();
        return stream->VideoProcessorBlt(processor.get(), target.get(), 0, 1, &input);
    }

    void process(ID3D11Texture2D* texture) {
        if (!fallback) {
            if (SUCCEEDED(blit(texture))) return;
            winrt::com_ptr<ID3D11Device> device;
            texture->GetDevice(device.put());
            D3D11_TEXTURE2D_DESC desc{};
            texture->GetDesc(&desc);
            desc.Usage = D3D11_USAGE_DEFAULT;
            desc.BindFlags = D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET;
            desc.CPUAccessFlags = 0;
            desc.MiscFlags = 0;
            winrt::check_hresult(device->CreateTexture2D(&desc, nullptr, fallback.put()));
        }
        context->CopyResource(fallback.get(), texture);
        winrt::check_hresult(blit(fallback.get()));
    }

    void copy(uint8_t* dest, const D3D11_MAPPED_SUBRESOURCE& source) const {
        const auto* row = static_cast<const uint8_t*>(source.pData);
        if (source.RowPitch == static_cast<UINT>(width)) {
            memcpy(dest, row, width * height);
            dest += width * height;
            row += width * height;
        } else {
            for (int i = 0; i < height; ++i, row += source.RowPitch, dest += width) {
                memcpy(dest, row, width);
            }
        }
        auto* v = dest + width * height / 4;
        for (int i = 0; i < height / 2; ++i, row += source.RowPitch) {
            int x = 0;
#if defined(_M_X64) || defined(__SSE2__)
            const auto mask = _mm_set1_epi16(255);
            for (; x + 32 <= width; x += 32) {
                const auto a = _mm_loadu_si128(reinterpret_cast<const __m128i*>(row + x));
                const auto b = _mm_loadu_si128(reinterpret_cast<const __m128i*>(row + x + 16));
                const auto u8 = _mm_packus_epi16(_mm_and_si128(a, mask), _mm_and_si128(b, mask));
                const auto v8 = _mm_packus_epi16(_mm_srli_epi16(a, 8), _mm_srli_epi16(b, 8));
                _mm_storeu_si128(reinterpret_cast<__m128i*>(dest), u8);
                _mm_storeu_si128(reinterpret_cast<__m128i*>(v), v8);
                dest += 16;
                v += 16;
            }
#endif
            for (; x < width; x += 2) {
                *dest++ = row[x];
                *v++ = row[x + 1];
            }
        }
    }

public:
    PlanarFrame convert(void* image, int w, int h, int max_w, int max_h) {
        using winrt::check_hresult;
        auto* texture = static_cast<ID3D11Texture2D*>(image);
        const int dw = (std::max)(2, (std::min)({w, max_w, w * max_h / h}) & ~1);
        const int dh = (std::max)(2, (std::min)({h, max_h, h * max_w / w}) & ~1);
        winrt::com_ptr<ID3D11Device> device;
        texture->GetDevice(device.put());
        if (sw != w || sh != h || width != dw || height != dh || owner.get() != device.get()) {
            *this = {};
            configure(texture, w, h, dw, dh);
            owner = std::move(device);
        }
        process(texture);
        context->CopyResource(staging.get(), output.get());
        PlanarFrame frame(cache);
        D3D11_MAPPED_SUBRESOURCE mapped{};
        check_hresult(context->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapped));
        copy(frame.data.get(), mapped);
        context->Unmap(staging.get(), 0);
        return frame;
    }
};

}
