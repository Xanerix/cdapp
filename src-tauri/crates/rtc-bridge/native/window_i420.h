#pragma once

#include <d3d11.h>
#include <winrt/base.h>
#include <algorithm>
#include <cstring>
#include <memory>

namespace window_capture {

struct PlanarFrame {
    int width;
    int height;
    std::unique_ptr<uint8_t[]> data;
};

class I420Converter {
    winrt::com_ptr<ID3D11VideoDevice> video;
    winrt::com_ptr<ID3D11VideoContext> stream;
    winrt::com_ptr<ID3D11DeviceContext> context;
    winrt::com_ptr<ID3D11VideoProcessorEnumerator> formats;
    winrt::com_ptr<ID3D11VideoProcessor> processor;
    winrt::com_ptr<ID3D11Texture2D> output, staging;
    winrt::com_ptr<ID3D11VideoProcessorOutputView> target;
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
    }

    void copy(uint8_t* dest, const D3D11_MAPPED_SUBRESOURCE& source) const {
        const auto* row = static_cast<const uint8_t*>(source.pData);
        for (int i = 0; i < height; ++i, row += source.RowPitch, dest += width) {
            memcpy(dest, row, width);
        }
        auto* v = dest + width * height / 4;
        for (int i = 0; i < height / 2; ++i, row += source.RowPitch) {
            for (int x = 0; x < width; x += 2) {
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
        if (sw != w || sh != h || width != dw || height != dh) {
            *this = {};
            configure(texture, w, h, dw, dh);
        }
        D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC desc{};
        desc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
        winrt::com_ptr<ID3D11VideoProcessorInputView> view;
        check_hresult(video->CreateVideoProcessorInputView(texture, formats.get(), &desc, view.put()));
        D3D11_VIDEO_PROCESSOR_STREAM input{};
        input.Enable = TRUE;
        input.pInputSurface = view.get();
        check_hresult(stream->VideoProcessorBlt(processor.get(), target.get(), 0, 1, &input));
        context->CopyResource(staging.get(), output.get());
        auto data = std::unique_ptr<uint8_t[]>(new uint8_t[width * height * 3 / 2]);
        D3D11_MAPPED_SUBRESOURCE mapped{};
        check_hresult(context->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapped));
        copy(data.get(), mapped);
        context->Unmap(staging.get(), 0);
        return {width, height, std::move(data)};
    }
};

}
