package cn.ayase.chisabot

import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/** 实时后台策略的前台服务：显示低优先级常驻通知，降低进程在后台被回收的概率。 */
class BackgroundKeepAliveService : Service() {
    override fun onCreate() {
        super.onCreate()
        PushNotifications.ensureChannels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val settings = PushPrefs.read(PushPrefs.prefs(this))
        if (!settings.enabled || settings.policy != BackgroundPolicy.Realtime) {
            stopSelf()
            return START_NOT_STICKY
        }
        val notification = PushNotifications.buildBackgroundNotification(this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                PushNotifications.BACKGROUND_NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
        } else {
            startForeground(PushNotifications.BACKGROUND_NOTIFICATION_ID, notification)
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
