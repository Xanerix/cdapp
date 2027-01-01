#include "agora_internal.h"
#include "window_capture.h"

#include <cstdio>
#include <mutex>

using namespace agora;
using namespace agora::rtc;
using namespace agora::media;

namespace {

char g_push_token[1024] = {0};
char g_push_channel[256] = {0};
uid_t g_push_uid = 0;
std::mutex g_push_lifecycle;
window_capture::Session g_capture;
bool g_capturing = false;
bool g_paused = false;
bool g_pause_dirty = false;
track_id_t g_track = agora_internal::kInvalidTrack;
video_track_id_t g_video_track = agora_internal::kInvalidTrack;
ScreenCaptureParameters g_cap;

volc_event_fn g_push_cb = nullptr;
share_peer_fn g_push_peer_cb = nullptr;
agora_voice_data_fn g_push_data_cb = nullptr;
void* g_push_user = nullptr;
bool g_audio = false;
int g_push_stream_id = 0;
bool g_push_stream_ready = false;

void pemit(int32_t kind, int32_t a = 0, int32_t b = 0, int32_t c = 0, int32_t d = 0) {
    AcquireSRWLockShared(&agora_internal::g_cb_lock);
    if (g_push_cb) g_push_cb(g_push_user, kind, a, b, c, d);
    ReleaseSRWLockShared(&agora_internal::g_cb_lock);
}

void pemit_peer(int32_t joined, uid_t uid) {
    char buf[16];
    snprintf(buf, sizeof buf, "%u", static_cast<unsigned int>(uid));
    AcquireSRWLockShared(&agora_internal::g_cb_lock);
    if (g_push_peer_cb) g_push_peer_cb(g_push_user, joined, buf);
    ReleaseSRWLockShared(&agora_internal::g_cb_lock);
}

void pemit_data(uid_t uid, int stream_id, const char* data, size_t len) {
    if (!data || len == 0) return;
    AcquireSRWLockShared(&agora_internal::g_cb_lock);
    if (g_push_data_cb)
        g_push_data_cb(g_push_user, static_cast<uint32_t>(uid), static_cast<int32_t>(stream_id),
                       reinterpret_cast<const uint8_t*>(data), static_cast<int32_t>(len));
    ReleaseSRWLockShared(&agora_internal::g_cb_lock);
}

void set_push_cb(volc_event_fn cb, share_peer_fn peer_cb, agora_voice_data_fn data_cb, void* user) {
    AcquireSRWLockExclusive(&agora_internal::g_cb_lock);
    g_push_cb = cb;
    g_push_peer_cb = peer_cb;
    g_push_data_cb = data_cb;
    g_push_user = user;
    g_audio = false;
    ReleaseSRWLockExclusive(&agora_internal::g_cb_lock);
}

void handle_local_video_stats(VIDEO_SOURCE_TYPE source, const LocalVideoStats& s) {
    if (!agora_internal::is_screen(source)) return;
    InterlockedExchange(&agora_internal::g_push_kbps, static_cast<LONG>(s.sentBitrate));
    InterlockedExchange(&agora_internal::g_push_fps, static_cast<LONG>(s.encoderOutputFrameRate));
    pemit(SHARE_EV_STATS, s.sentBitrate, s.encoderOutputFrameRate, s.encodedFrameWidth, s.encodedFrameHeight);
    const int hevc = s.encoderOutputFrameRate > 0 && s.codecType != VIDEO_CODEC_NONE ? s.codecType == VIDEO_CODEC_H265 : -1;
    pemit(SHARE_EV_ENCODER, hevc, s.txPacketLossRate, s.encoderOutputFrameRate, s.sentFrameRate);
}

struct InitHandler : IRtcEngineEventHandler {
    void onFirstLocalVideoFrame(VIDEO_SOURCE_TYPE source, int width, int height, int) override {
        if (agora_internal::is_screen(source)) pemit(SHARE_EV_FIRST_FRAME, width, height);
    }
    void onVideoSizeChanged(VIDEO_SOURCE_TYPE source, uid_t uid, int width, int height, int) override {
        if (uid == 0 && agora_internal::is_screen(source)) pemit(SHARE_EV_SIZE_CHANGED, width, height);
    }
    void onLocalVideoStateChanged(VIDEO_SOURCE_TYPE source, LOCAL_VIDEO_STREAM_STATE state,
                                  LOCAL_VIDEO_STREAM_REASON reason) override {
        if (!agora_internal::is_screen(source)) return;
        if (reason == LOCAL_VIDEO_STREAM_REASON_SCREEN_CAPTURE_WINDOW_CLOSED) pemit(SHARE_EV_SOURCE_GONE);
        if (reason == LOCAL_VIDEO_STREAM_REASON_SCREEN_CAPTURE_WINDOW_MINIMIZED) pemit(SHARE_EV_PAUSED, 1);
        if (reason == LOCAL_VIDEO_STREAM_REASON_SCREEN_CAPTURE_WINDOW_RECOVER_FROM_MINIMIZED) pemit(SHARE_EV_PAUSED, 0);
        pemit(SHARE_EV_VIDEO_STATE, state, reason);
    }
    void onLocalVideoStats(VIDEO_SOURCE_TYPE source, const LocalVideoStats& s) override {
        handle_local_video_stats(source, s);
    }
} g_init_handler;

struct PushHandler : IRtcEngineEventHandler {
    void onJoinChannelSuccess(const char*, uid_t, int) override { pemit(SHARE_EV_ROOM_STATE, 0); }
    void onRejoinChannelSuccess(const char*, uid_t, int) override { pemit(SHARE_EV_ROOM_STATE, 0); }
    void onError(int err, const char*) override { pemit(SHARE_EV_ERROR, err); }
    void onTokenPrivilegeWillExpire(const char*) override { pemit(SHARE_EV_TOKEN_WILL_EXPIRE); }
    void onUserJoined(uid_t uid, int) override { pemit_peer(1, uid); }
    void onUserOffline(uid_t uid, USER_OFFLINE_REASON_TYPE) override { pemit_peer(0, uid); }
    void onStreamMessage(uid_t uid, int streamId, const char* data, size_t length, uint64_t) override {
        pemit_data(uid, streamId, data, length);
    }
    void onLocalVideoStats(VIDEO_SOURCE_TYPE source, const LocalVideoStats& s) override {
        handle_local_video_stats(source, s);
    }
    void onConnectionStateChanged(CONNECTION_STATE_TYPE state, CONNECTION_CHANGED_REASON_TYPE reason) override {
        pemit(SHARE_EV_CONNECTION, state, reason);
        if (state == CONNECTION_STATE_FAILED) pemit(SHARE_EV_ROOM_STATE, -10000 - static_cast<int32_t>(reason));
    }
} g_push_handler;

RtcConnection push_conn() { return RtcConnection(g_push_channel, g_push_uid); }

int configure_simulcast(const agora_video_layer& layer) {
    SimulcastStreamConfig config;
    auto* engine = agora_internal::g_engine;
    if (layer.frame_rate > 0) {
        config.dimensions = VideoDimensions(layer.width, layer.height);
        config.framerate = layer.frame_rate;
        config.kBitrate = layer.kbps;
        if (engine->setDualStreamModeEx(AUTO_SIMULCAST_STREAM, config, push_conn()) == 0) return 0;
    }
    return engine->setDualStreamModeEx(DISABLE_SIMULCAST_STREAM, {}, push_conn());
}

window_capture::Delivery send_texture(void* texture, int width, int height, uint32_t id) {
    media::base::ExternalVideoFrame frame;
    frame.type = media::base::ExternalVideoFrame::VIDEO_BUFFER_TEXTURE;
    frame.format = media::base::VIDEO_TEXTURE_ID3D11TEXTURE2D;
    frame.d3d11Texture2d = texture;
    frame.stride = width;
    frame.height = height;
    return agora_internal::g_media->pushVideoFrame(&frame, id) == 0
        ? window_capture::Delivery::Sent : window_capture::Delivery::Failed;
}

bool start_external(const window_capture::Source& source, int fps) {
    if (agora_internal::g_media) g_video_track = agora_internal::g_engine->createCustomVideoTrack();
    if (g_video_track == agora_internal::kInvalidTrack) {
        pemit(SHARE_EV_CAPTURE_FAILURE, 9);
        return false;
    }
    ReleaseSRWLockExclusive(&agora_internal::g_lock);
    const bool started = g_capture.start(source, g_video_track, fps, send_texture, pemit);
    AcquireSRWLockExclusive(&agora_internal::g_lock);
    if (started) return true;
    if (g_capture.draining()) return false;
    agora_internal::g_engine->destroyCustomVideoTrack(g_video_track);
    g_video_track = agora_internal::kInvalidTrack;
    return false;
}

void stop_push() {
    set_push_cb(nullptr, nullptr, nullptr, nullptr);
    if (g_video_track != agora_internal::kInvalidTrack) g_capturing = false;
    if (!g_capture.stop(agora_live_stop)) return;
    agora_internal::stop_preview(true);
    if (agora_internal::g_engine) {
        if (g_video_track != agora_internal::kInvalidTrack)
            agora_internal::g_engine->destroyCustomVideoTrack(g_video_track);
        else if (g_capturing)
            agora_internal::g_engine->stopScreenCapture();
        if (agora_internal::g_pushing) agora_internal::g_engine->leaveChannelEx(push_conn());
        if (g_track != agora_internal::kInvalidTrack && agora_internal::g_media)
            agora_internal::g_media->destroyCustomAudioTrack(g_track);
    }
    g_capturing = false;
    g_paused = false;
    g_pause_dirty = false;
    g_track = agora_internal::kInvalidTrack;
    g_video_track = agora_internal::kInvalidTrack;
    g_push_stream_id = 0;
    g_push_stream_ready = false;
    agora_internal::g_pushing = false;
    g_push_channel[0] = 0;
    g_push_uid = 0;
    InterlockedExchange(&agora_internal::g_push_kbps, 0);
    InterlockedExchange(&agora_internal::g_push_fps, 0);
    SecureZeroMemory(g_push_token, sizeof g_push_token);
    agora_internal::release_if_idle();
}

int start_internal(const window_capture::Source& source, int& raw) {
    auto* engine = agora_internal::g_engine;
    if (source.window) {
        if (!source.valid()) return SHARE_ERR_SOURCE;
        raw = engine->startScreenCaptureByWindowId(reinterpret_cast<int64_t>(source.window), {}, g_cap);
        return raw ? SHARE_ERR_CAPTURE : SHARE_OK;
    }
    MONITORINFOEXW info{};
    if (!source.monitor_info(info)) return SHARE_ERR_SOURCE;
    const RECT& r = info.rcMonitor;
    rtc::Rectangle rect(r.left, r.top, r.right - r.left, r.bottom - r.top);
    int64_t display_id = 0;
    const bool found = agora_internal::find_display_id(source, rect, &display_id);
    MONITORINFOEXW current{};
    if (!source.monitor_info(current) || !EqualRect(&r, &current.rcMonitor)) return SHARE_ERR_SOURCE;
    raw = found ? engine->startScreenCaptureByDisplayId(display_id, {}, g_cap)
                : engine->startScreenCaptureByScreenRect(rect, {}, g_cap);
    return raw ? SHARE_ERR_CAPTURE : SHARE_OK;
}

}

namespace agora_internal {

bool g_pushing = false;
volatile LONG g_push_kbps = 0;
volatile LONG g_push_fps = 0;

IRtcEngineEventHandler* init_handler() { return &g_init_handler; }

}

extern "C" int32_t agora_live_start(const volc_live* live, int32_t china, volc_event_fn cb, share_peer_fn peer_cb,
                                    agora_voice_data_fn data_cb, void* user, int32_t* sdk_rc) {
    int32_t rc = SHARE_OK;
    int raw = 0;
    uid_t uid = 0;
    const window_capture::Source source(live->source_kind, live->source_id, live->window_owner);
    std::lock_guard guard(g_push_lifecycle);
    AcquireSRWLockExclusive(&agora_internal::g_lock);
    if (agora_internal::g_pushing) {
        rc = SHARE_ERR_STATE;
    } else if (!agora_internal::parse_uid(live->uid, &uid) || !source.valid()) {
        rc = SHARE_ERR_SOURCE;
    } else {
        g_push_uid = uid;
        g_push_stream_id = 0;
        g_push_stream_ready = false;
        agora_internal::copy_str(g_push_token, sizeof g_push_token, live->token);
        agora_internal::copy_str(g_push_channel, sizeof g_push_channel, live->room);
        if (cb) cb(user, SHARE_EV_START_STAGE, SHARE_START_ENGINE, 0, 0, 0);
        rc = agora_internal::ensure_engine(live->app_id, &raw, china != 0);
        if (rc != SHARE_OK) {
            stop_push();
        } else {
            set_push_cb(cb, peer_cb, data_cb, user);
            if (live->audio && agora_internal::g_media) {
                AudioTrackConfig tc;
                tc.enableLocalPlayback = false;
                g_track = agora_internal::g_media->createCustomAudioTrack(AUDIO_TRACK_MIXABLE, tc);
            }
            ChannelMediaOptions o;
            o.clientRoleType = CLIENT_ROLE_BROADCASTER;
            o.autoSubscribeAudio = false;
            o.autoSubscribeVideo = false;
            o.publishCameraTrack = false;
            o.publishMicrophoneTrack = false;
            o.publishScreenTrack = false;
            pemit(SHARE_EV_START_STAGE, SHARE_START_JOIN);
            raw = agora_internal::g_engine->joinChannelEx(g_push_token, push_conn(), o, &g_push_handler);
            if (raw != 0) {
                stop_push();
                rc = SHARE_ERR_JOIN;
            } else {
                agora_internal::g_pushing = true;
                int sid = 0;
                if (agora_internal::g_engine->createDataStreamEx(&sid, true, true, push_conn()) == 0) {
                    g_push_stream_id = sid;
                    g_push_stream_ready = true;
                }
                g_cap = ScreenCaptureParameters();
                g_cap.dimensions = VideoDimensions(live->width, live->height);
                g_cap.frameRate = live->frame_rate;
                g_cap.bitrate = live->max_kbps;
                g_cap.captureMouseCursor = true;
                g_cap.enableHighLight = true;
                g_cap.highLightColor = 0xFFFFD700;
                g_cap.highLightWidth = 5;
                pemit(SHARE_EV_START_STAGE, SHARE_START_WGC);
                const bool external = start_external(source, live->frame_rate);
                if (g_capture.draining()) rc = SHARE_ERR_CAPTURE_TIMEOUT;
                else if (!external) {
                    pemit(SHARE_EV_START_STAGE, SHARE_START_FALLBACK);
                    rc = start_internal(source, raw);
                }
                if (rc != SHARE_OK) {
                    stop_push();
                } else {
                    g_capturing = true;
                    pemit(SHARE_EV_CAPTURE_MODE, external);
                }
            }
        }
    }
    ReleaseSRWLockExclusive(&agora_internal::g_lock);
    if (sdk_rc) *sdk_rc = raw;
    return rc;
}

extern "C" int32_t agora_live_connected(void) {
    AcquireSRWLockShared(&agora_internal::g_lock);
    const bool connected = agora_internal::g_engine && agora_internal::g_pushing &&
        agora_internal::g_engine->getConnectionStateEx(push_conn()) == CONNECTION_STATE_CONNECTED;
    ReleaseSRWLockShared(&agora_internal::g_lock);
    return connected;
}

extern "C" int32_t agora_publish(int32_t* sdk_rc) {
    int32_t rc = SHARE_ERR_STATE;
    int raw = 0;
    AcquireSRWLockExclusive(&agora_internal::g_lock);
    if (agora_internal::g_engine && agora_internal::g_pushing && g_capturing) {
        ChannelMediaOptions o;
        o.publishScreenTrack = g_video_track == agora_internal::kInvalidTrack;
        if (g_video_track != agora_internal::kInvalidTrack) {
            o.publishCustomVideoTrack = true;
            o.customVideoTrackId = g_video_track;
        }
        if (g_track != agora_internal::kInvalidTrack) {
            o.publishCustomAudioTrack = true;
            o.publishCustomAudioTrackId = static_cast<int>(g_track);
        }
        raw = agora_internal::g_engine->updateChannelMediaOptionsEx(o, push_conn());
        rc = raw == 0 ? SHARE_OK : SHARE_ERR_PUBLISH;
        if (raw == 0 && g_track != agora_internal::kInvalidTrack) {
            AcquireSRWLockExclusive(&agora_internal::g_cb_lock);
            g_audio = true;
            ReleaseSRWLockExclusive(&agora_internal::g_cb_lock);
        }
    }
    ReleaseSRWLockExclusive(&agora_internal::g_lock);
    if (sdk_rc) *sdk_rc = raw;
    return rc;
}

extern "C" int32_t agora_encoder(int32_t width, int32_t height, int32_t frame_rate, int32_t max_kbps,
                                  const agora_video_layer* secondary, int32_t* sdk_rc) {
    int32_t rc = SHARE_ERR_STATE;
    int raw = 0;
    AcquireSRWLockExclusive(&agora_internal::g_lock);
    if (agora_internal::g_engine && agora_internal::g_pushing && g_capturing) {
        g_cap.dimensions = VideoDimensions(width, height);
        g_cap.frameRate = frame_rate;
        g_cap.bitrate = max_kbps;
        if (g_video_track != agora_internal::kInvalidTrack) {
            VideoEncoderConfiguration config(width, height, frame_rate, max_kbps, ORIENTATION_MODE_ADAPTIVE);
            config.degradationPreference = MAINTAIN_FRAMERATE;
            config.advanceOptions.compressionPreference = PREFER_LOW_LATENCY;
            raw = agora_internal::g_engine->setVideoEncoderConfigurationEx(config, push_conn());
            if (!raw) g_capture.set_rate(frame_rate);
        } else {
            raw = agora_internal::g_engine->updateScreenCaptureParameters(g_cap);
        }
        if (!raw && secondary) raw = configure_simulcast(*secondary);
        rc = raw == 0 ? SHARE_OK : SHARE_ERR_ENCODER;
    }
    ReleaseSRWLockExclusive(&agora_internal::g_lock);
    if (sdk_rc) *sdk_rc = raw;
    return rc;
}

extern "C" int32_t agora_token(const char* token, int32_t* sdk_rc) {
    int32_t rc = SHARE_ERR_STATE;
    int raw = 0;
    AcquireSRWLockExclusive(&agora_internal::g_lock);
    if (agora_internal::g_engine && agora_internal::g_pushing) {
        agora_internal::copy_str(g_push_token, sizeof g_push_token, token);
        ChannelMediaOptions o;
        o.token = g_push_token;
        raw = agora_internal::g_engine->updateChannelMediaOptionsEx(o, push_conn());
        rc = raw == 0 ? SHARE_OK : SHARE_ERR_TOKEN;
    }
    ReleaseSRWLockExclusive(&agora_internal::g_lock);
    if (sdk_rc) *sdk_rc = raw;
    return rc;
}

extern "C" void agora_live_stop(void) {
    std::lock_guard guard(g_push_lifecycle);
    AcquireSRWLockExclusive(&agora_internal::g_lock);
    if (agora_internal::g_pushing) stop_push();
    ReleaseSRWLockExclusive(&agora_internal::g_lock);
}

extern "C" int32_t agora_pause(int32_t paused, int32_t* sdk_rc) {
    int32_t rc = SHARE_ERR_STATE;
    int raw = 0;
    AcquireSRWLockExclusive(&agora_internal::g_lock);
    if (agora_internal::g_engine && agora_internal::g_pushing) {
        rc = SHARE_OK;
        if ((paused != 0) != g_paused || g_pause_dirty) {
            const bool next = paused != 0;
            g_pause_dirty = true;
            const RtcConnection conn = push_conn();
            raw = agora_internal::g_engine->muteLocalVideoStreamEx(next, conn);
            if (raw == 0) {
                raw = agora_internal::g_engine->muteLocalAudioStreamEx(next, conn);
                if (raw != 0) {
                    const int rollback = agora_internal::g_engine->muteLocalVideoStreamEx(g_paused, conn);
                    if (rollback != 0) raw = rollback;
                }
            }
            if (raw != 0) {
                rc = SHARE_ERR_PUBLISH;
            } else {
                g_paused = next;
                g_pause_dirty = false;
                agora_internal::pause_preview(g_paused);
            }
        }
    }
    ReleaseSRWLockExclusive(&agora_internal::g_lock);
    if (sdk_rc) *sdk_rc = raw;
    return rc;
}

extern "C" int32_t agora_own_start(volc_event_fn cb, volc_frame_fn frame, void* user, int32_t* sdk_rc) {
    int32_t rc = SHARE_ERR_STATE;
    int raw = 0;
    AcquireSRWLockExclusive(&agora_internal::g_lock);
    if (agora_internal::g_engine && agora_internal::g_media && agora_internal::g_pushing && g_capturing)
        rc = agora_internal::start_preview(cb, frame, user, g_paused, raw);
    ReleaseSRWLockExclusive(&agora_internal::g_lock);
    if (sdk_rc) *sdk_rc = raw;
    return rc;
}

extern "C" int32_t agora_live_send_data(const uint8_t* data, int32_t len, int32_t* sdk_rc) {
    int32_t rc = SHARE_ERR_STATE;
    int raw = 0;
    if (!data || len <= 0) {
        if (sdk_rc) *sdk_rc = raw;
        return rc;
    }
    bool need_create = false;
    AcquireSRWLockShared(&agora_internal::g_lock);
    if (agora_internal::g_engine && agora_internal::g_pushing) {
        if (g_push_stream_ready) {
            const RtcConnection conn = push_conn();
            raw = agora_internal::g_engine->sendStreamMessageEx(
                g_push_stream_id, reinterpret_cast<const char*>(data), static_cast<size_t>(len), conn);
            rc = raw == 0 ? SHARE_OK : SHARE_ERR_DATA_STREAM;
        } else {
            need_create = true;
        }
    }
    ReleaseSRWLockShared(&agora_internal::g_lock);
    if (need_create) {
        AcquireSRWLockExclusive(&agora_internal::g_lock);
        if (agora_internal::g_engine && agora_internal::g_pushing) {
            const RtcConnection conn = push_conn();
            if (!g_push_stream_ready) {
                int sid = 0;
                raw = agora_internal::g_engine->createDataStreamEx(&sid, true, true, conn);
                if (raw == 0) {
                    g_push_stream_id = sid;
                    g_push_stream_ready = true;
                } else {
                    rc = SHARE_ERR_DATA_STREAM;
                }
            }
            if (g_push_stream_ready) {
                raw = agora_internal::g_engine->sendStreamMessageEx(
                    g_push_stream_id, reinterpret_cast<const char*>(data), static_cast<size_t>(len), conn);
                rc = raw == 0 ? SHARE_OK : SHARE_ERR_DATA_STREAM;
            }
        }
        ReleaseSRWLockExclusive(&agora_internal::g_lock);
    }
    if (sdk_rc) *sdk_rc = raw;
    return rc;
}

extern "C" int32_t agora_push_audio(const int16_t* pcm, int32_t frames, int32_t* sdk_rc) {
    int32_t rc = SHARE_ERR_STATE;
    int raw = 0;
    if (TryAcquireSRWLockShared(&agora_internal::g_lock)) {
        AcquireSRWLockShared(&agora_internal::g_cb_lock);
        const bool on = g_audio;
        ReleaseSRWLockShared(&agora_internal::g_cb_lock);
        if (on && agora_internal::g_media && agora_internal::g_pushing && g_track != agora_internal::kInvalidTrack) {
            IAudioFrameObserverBase::AudioFrame f;
            f.type = IAudioFrameObserverBase::FRAME_TYPE_PCM16;
            f.samplesPerChannel = frames;
            f.bytesPerSample = TWO_BYTES_PER_SAMPLE;
            f.channels = 2;
            f.samplesPerSec = 48000;
            f.buffer = const_cast<int16_t*>(pcm);
            raw = agora_internal::g_media->pushAudioFrame(&f, g_track);
            rc = raw == 0 ? SHARE_OK : SHARE_ERR_AUDIO;
        }
        ReleaseSRWLockShared(&agora_internal::g_lock);
    }
    if (sdk_rc) *sdk_rc = raw;
    return rc;
}
