#pragma once

#include "agora_bridge.h"

#include <windows.h>
#include "IAgoraRtcEngine.h"
#include "IAgoraRtcEngineEx.h"
#include "IAgoraMediaEngine.h"

namespace window_capture { struct Source; }

namespace agora_internal {

inline constexpr agora::rtc::track_id_t kInvalidTrack = 0xFFFFFFFFu;

extern SRWLOCK g_lock;
extern agora::rtc::IRtcEngineEx* g_engine;
extern agora::media::IMediaEngine* g_media;
extern SRWLOCK g_cb_lock;

extern bool g_pushing;
extern volatile LONG g_push_kbps;
extern volatile LONG g_push_fps;

extern bool g_watching;
extern volatile LONG g_watch_kbps;

extern bool g_voice_active;
extern agora::rtc::uid_t g_voice_uid;
extern volatile LONG g_v_rtt;
extern volatile LONG g_v_tx_kbps;
extern volatile LONG g_v_rx_kbps;
extern volatile LONG g_v_tx_loss;
extern volatile LONG g_v_rx_loss;
extern volatile LONGLONG g_v_pcm_in;
extern volatile LONGLONG g_v_pcm_out;

void copy_str(char* dst, size_t cap, const char* src);
bool parse_uid(const char* s, agora::rtc::uid_t* out);
bool find_display_id(const window_capture::Source& source, const agora::rtc::Rectangle& rect, int64_t* out_id);
int32_t ensure_engine(const char* app_id, int* raw, bool china = false);
void release_if_idle();

inline bool is_screen(agora::rtc::VIDEO_SOURCE_TYPE source) {
    return source == agora::rtc::VIDEO_SOURCE_SCREEN_PRIMARY || source == agora::rtc::VIDEO_SOURCE_CUSTOM;
}

int32_t start_preview(volc_event_fn cb, volc_frame_fn frame, void* user, bool paused, int& raw);
void pause_preview(bool paused);
void stop_preview(bool notify);

agora::rtc::IRtcEngineEventHandler* init_handler();
agora::media::IVideoEncodedFrameObserver* encoded_observer();

}
