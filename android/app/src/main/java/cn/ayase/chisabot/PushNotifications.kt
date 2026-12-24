package cn.ayase.chisabot

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

/** 通知通道与本地通知展示（无内容推送只显示类型与会话入口）。 */
object PushNotifications {
    const val CHANNEL_REPLIES = "chisabot_replies"
    const val CHANNEL_NEEDS_YOU = "chisabot_needs_you"
    const val CHANNEL_BACKGROUND = "chisabot_background"
    const val BACKGROUND_NOTIFICATION_ID = 4901

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val replies = NotificationChannel(
            CHANNEL_REPLIES,
            "回复与任务",
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = "Bot 回复、任务完成与推送测试"
            setShowBadge(true)
        }
        val needsYou = NotificationChannel(
            CHANNEL_NEEDS_YOU,
            "需要你处理",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "审批、提问等需要你处理的提醒"
            enableVibration(true)
            setShowBadge(true)
        }
        val background = NotificationChannel(
            CHANNEL_BACKGROUND,
            "后台连接",
            NotificationManager.IMPORTANCE_MIN,
        ).apply {
            description = "实时后台策略保持连接时显示"
            setShowBadge(false)
            setSound(null, null)
            enableVibration(false)
        }
        manager.createNotificationChannel(replies)
        manager.createNotificationChannel(needsYou)
        manager.createNotificationChannel(background)
    }

    fun post(context: Context, payload: PushPayload): Boolean {
        ensureChannels(context)
        val manager = NotificationManagerCompat.from(context)
        if (!manager.areNotificationsEnabled()) return false
        val channelId = PushPolicy.notificationChannelId(payload.kind)
        val launch = Intent(context, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            data = Uri.parse(payload.deepLink)
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val requestCode = PushPolicy.notificationId(payload)
        val pending = PendingIntent.getActivity(
            context,
            requestCode,
            launch,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.drawable.ic_chisabot_notification)
            .setColor(0xFF4D6BFE.toInt())
            .setContentTitle(payload.title)
            .setContentText(payload.body.ifEmpty { "打开 ChisaBot 查看" })
            .setAutoCancel(true)
            .setCategory(
                if (payload.kind == "needs-input") NotificationCompat.CATEGORY_REMINDER
                else NotificationCompat.CATEGORY_MESSAGE,
            )
            .setPriority(
                if (payload.kind == "needs-input") NotificationCompat.PRIORITY_HIGH
                else NotificationCompat.PRIORITY_DEFAULT,
            )
            .setContentIntent(pending)
        return try {
            manager.notify(payload.collapseId, requestCode, builder.build())
            true
        } catch (_: SecurityException) {
            false
        }
    }

    fun postTest(context: Context): Boolean {
        val payload = PushPayload(
            notificationId = "local-test",
            kind = "test",
            title = "ChisaBot 推送测试",
            body = "通知通道已就绪，点击可打开 ChisaBot。",
            channelId = null,
            agentId = null,
            deepLink = "chisabot://channel/home",
            collapseId = "chisabot_test",
        )
        return post(context, payload)
    }

    fun buildBackgroundNotification(context: Context): Notification {
        ensureChannels(context)
        val launch = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val pending = PendingIntent.getActivity(
            context,
            BACKGROUND_NOTIFICATION_ID,
            launch,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(context, CHANNEL_BACKGROUND)
            .setSmallIcon(R.drawable.ic_chisabot_notification)
            .setColor(0xFF4D6BFE.toInt())
            .setContentTitle("ChisaBot")
            .setContentText("实时后台策略：正在保持连接")
            .setOngoing(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(pending)
            .build()
    }
}
