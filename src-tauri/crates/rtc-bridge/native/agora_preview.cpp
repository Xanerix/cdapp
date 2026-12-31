#include "agora_internal.h"
#include "agora_preview.h"

using namespace agora;
using namespace agora::rtc;
using namespace agora::media;

namespace {

SRWLOCK g_ocb_lock = SRWLOCK_INIT;
bool g_own = false;
volc_event_fn g_ocb = nullptr;
volc_frame_fn g_oframe = nullptr;
void* g_ouser = nullptr;
uint8_t* g_obuf = nullptr;
size_t g_ocap = 0;
agora_internal::PreviewPacer g_preview;

void oemit(int32_t kind, int32_t a = 0, int32_t b = 0) {
    AcquireSRWLockShared(&g_ocb_lock);
    if (g_ocb) g_ocb(g_ouser, kind, a, b, 0, 0);
    ReleaseSRWLockShared(&g_ocb_lock);
}

void set_ocb(volc_event_fn cb, volc_frame_fn frame, void* user) {
    AcquireSRWLockExclusive(&g_ocb_lock);
    g_ocb = cb;
    g_oframe = frame;
    g_ouser = user;
    g_preview = {};
    if (!frame && g_obuf) {
        HeapFree(GetProcessHeap(), 0, g_obuf);
        g_obuf = nullptr;
        g_ocap = 0;
    }
    ReleaseSRWLockExclusive(&g_ocb_lock);
}

void copy_plane(uint8_t* dst, const uint8_t* src, int stride, int w, int h, int step) {
    for (int y = 0; y < h; y++) {
        const uint8_t* s = src + static_cast<size_t>(y) * step * stride;
        uint8_t* d = dst + static_cast<size_t>(y) * w;
        if (step == 1) {
            CopyMemory(d, s, w);
        } else {
            for (int x = 0; x < w; x++) d[x] = s[x * step];
        }
    }
}

constexpr int kOwnMaxWidth = 1280;

struct OwnFrameObserver : IVideoFrameObserver {
    bool onCaptureVideoFrame(VIDEO_SOURCE_TYPE, VideoFrame&) override { return true; }
    bool onPreEncodeVideoFrame(VIDEO_SOURCE_TYPE source, VideoFrame& f) override {
        if (!agora_internal::is_screen(source) || f.type != media::base::VIDEO_PIXEL_I420 || !f.yBuffer || !f.uBuffer || !f.vBuffer ||
            f.width <= 0 || f.height <= 0)
            return true;
        AcquireSRWLockExclusive(&g_ocb_lock);
        auto next = g_preview;
        if (g_oframe && next.allow(std::chrono::steady_clock::now())) {
            const int step = (f.width + kOwnMaxWidth - 1) / kOwnMaxWidth;
            const int w = (f.width / step) & ~1, h = (f.height / step) & ~1;
            const size_t size = static_cast<size_t>(w) * h * 3 / 2;
            if (size > g_ocap) {
                if (g_obuf) HeapFree(GetProcessHeap(), 0, g_obuf);
                g_obuf = static_cast<uint8_t*>(HeapAlloc(GetProcessHeap(), 0, size));
                g_ocap = g_obuf ? size : 0;
            }
            if (g_obuf && w > 0 && h > 0) {
                uint8_t* y = g_obuf;
                uint8_t* u = y + static_cast<size_t>(w) * h;
                uint8_t* v = u + static_cast<size_t>(w / 2) * (h / 2);
                copy_plane(y, f.yBuffer, f.yStride, w, h, step);
                copy_plane(u, f.uBuffer, f.uStride, w / 2, h / 2, step);
                copy_plane(v, f.vBuffer, f.vStride, w / 2, h / 2, step);
                g_preview = next;
                g_oframe(g_ouser, g_obuf, static_cast<int32_t>(size), SHARE_FRAME_I420, 1, w, h,
                         static_cast<int64_t>(f.renderTimeMs) * 1000);
            }
        }
        ReleaseSRWLockExclusive(&g_ocb_lock);
        return true;
    }
    bool onMediaPlayerVideoFrame(VideoFrame&, int) override { return true; }
    bool onRenderVideoFrame(const char*, uid_t, VideoFrame&) override { return true; }
    bool onTranscodedVideoFrame(VideoFrame&) override { return true; }
    VIDEO_FRAME_PROCESS_MODE getVideoFrameProcessMode() override { return PROCESS_MODE_READ_ONLY; }
    media::base::VIDEO_PIXEL_FORMAT getVideoFormatPreference() override { return media::base::VIDEO_PIXEL_I420; }
    uint32_t getObservedFramePosition() override { return media::base::POSITION_PRE_ENCODER; }
} g_own_observer;

}

namespace agora_internal {

int32_t start_preview(volc_event_fn cb, volc_frame_fn frame, void* user, bool paused, int& raw) {
    if (g_own) return SHARE_ERR_STATE;
    set_ocb(cb, frame, user);
    raw = g_media->registerVideoFrameObserver(&g_own_observer);
    if (raw != 0) {
        set_ocb(nullptr, nullptr, nullptr);
        return SHARE_ERR_ENGINE;
    }
    g_own = true;
    oemit(SHARE_WEV_ROOM_STATE, 0);
    oemit(SHARE_WEV_PUBLISH, 1);
    if (paused) pause_preview(true);
    return SHARE_OK;
}

void pause_preview(bool paused) {
    if (g_own) oemit(SHARE_WEV_PAUSED, paused ? 1 : 0);
}

void stop_preview(bool notify) {
    if (!g_own) return;
    if (notify) oemit(SHARE_WEV_ENDED);
    g_own = false;
    if (g_media) g_media->registerVideoFrameObserver(nullptr);
    set_ocb(nullptr, nullptr, nullptr);
}

}

extern "C" int32_t agora_own_key_frame(void) {
    AcquireSRWLockShared(&agora_internal::g_lock);
    const int32_t rc = g_own ? SHARE_OK : SHARE_ERR_STATE;
    ReleaseSRWLockShared(&agora_internal::g_lock);
    return rc;
}

extern "C" void agora_own_stop(void) {
    AcquireSRWLockExclusive(&agora_internal::g_lock);
    agora_internal::stop_preview(false);
    ReleaseSRWLockExclusive(&agora_internal::g_lock);
}
