package cn.ayase.chisabot

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build

/** 接收 UnifiedPush 分发器的 endpoint / 消息 / 注销广播。 */
class UnifiedPushReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent == null) return
        val prefs = PushPrefs.prefs(context)
        val settings = PushPrefs.read(prefs)
        val token = intent.getStringExtra(UnifiedPushClient.EXTRA_TOKEN)
        if (settings.token.isNullOrBlank() || token != settings.token) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val sender = sentFromPackage
            if (!settings.distributor.isNullOrBlank() && sender != null && sender != settings.distributor) return
        }
        val id = intent.getStringExtra(UnifiedPushClient.EXTRA_ID).orEmpty()
        when (intent.action) {
            UnifiedPushClient.ACTION_NEW_ENDPOINT -> {
                val endpoint = intent.getStringExtra(UnifiedPushClient.EXTRA_ENDPOINT)?.trim().orEmpty()
                if (!PushPolicy.isSafeEndpoint(endpoint)) return
                prefs.edit()
                    .putString(PushPrefs.KEY_ENDPOINT, endpoint)
                    .remove(PushPrefs.KEY_DEVICE_ID)
                    .remove(PushPrefs.KEY_ERROR)
                    .apply()
                settings.distributor?.let { UnifiedPushClient.ack(context, it, token, id) }
                val pending = goAsync()
                Thread {
                    try {
                        PushRegistrar.registerEndpoint(context.applicationContext, endpoint)
                    } finally {
                        runCatching { pending.finish() }
                    }
                }.start()
            }
            UnifiedPushClient.ACTION_UNREGISTERED -> {
                val deviceId = settings.deviceId
                prefs.edit()
                    .remove(PushPrefs.KEY_ENDPOINT)
                    .remove(PushPrefs.KEY_DEVICE_ID)
                    .putString(PushPrefs.KEY_ERROR, "分发器已注销该设备")
                    .apply()
                settings.distributor?.let { UnifiedPushClient.ack(context, it, token, id) }
                if (!deviceId.isNullOrBlank()) {
                    val pending = goAsync()
                    Thread {
                        try {
                            PushRegistrar.unregisterDevice(context.applicationContext, deviceId)
                        } finally {
                            runCatching { pending.finish() }
                        }
                    }.start()
                }
            }
            UnifiedPushClient.ACTION_REGISTRATION_FAILED -> {
                val reason = intent.getStringExtra(UnifiedPushClient.EXTRA_REASON)
                    ?: intent.getStringExtra(UnifiedPushClient.EXTRA_MESSAGE)
                    ?: "UnifiedPush 注册失败"
                prefs.edit().putString(PushPrefs.KEY_ERROR, reason.take(200)).apply()
            }
            UnifiedPushClient.ACTION_TEMP_UNAVAILABLE -> {
                prefs.edit().putString(PushPrefs.KEY_ERROR, "UnifiedPush 分发器暂时不可用").apply()
            }
            UnifiedPushClient.ACTION_MESSAGE -> {
                val bytes = intent.getByteArrayExtra(UnifiedPushClient.EXTRA_BYTES_MESSAGE)
                val raw = when {
                    bytes != null && bytes.isNotEmpty() -> {
                        if (bytes.size > PushPolicy.MAX_PAYLOAD_BYTES) return
                        String(bytes, Charsets.UTF_8)
                    }
                    else -> intent.getStringExtra(UnifiedPushClient.EXTRA_MESSAGE)
                } ?: return
                settings.distributor?.let { UnifiedPushClient.ack(context, it, token, id) }
                val payload = PushPolicy.parsePayload(raw) ?: return
                if (PushPolicy.shouldNotify(settings, PushRuntime.foreground, PushRuntime.activeChannelId, payload)) {
                    PushNotifications.post(context, payload)
                }
            }
        }
    }
}
