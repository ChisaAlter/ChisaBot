package cn.ayase.chisabot

import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat

/** 按三档后台策略启动/停止前台保活服务与周期同步任务。 */
object BackgroundPolicyController {
    const val SYNC_JOB_ID = 4921

    fun apply(context: Context) {
        val settings = PushPrefs.read(PushPrefs.prefs(context))
        val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler
        if (settings.enabled && settings.policy == BackgroundPolicy.Balanced) {
            val interval = settings.policy.periodicSyncMs.coerceAtLeast(15L * 60L * 1000L)
            val info = JobInfo.Builder(
                SYNC_JOB_ID,
                ComponentName(context, BackgroundSyncJobService::class.java),
            )
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(interval)
                .setPersisted(true)
                .build()
            runCatching { scheduler?.schedule(info) }
        } else {
            runCatching { scheduler?.cancel(SYNC_JOB_ID) }
        }
        if (settings.enabled && settings.policy == BackgroundPolicy.Realtime) {
            runCatching {
                ContextCompat.startForegroundService(
                    context,
                    Intent(context, BackgroundKeepAliveService::class.java),
                )
            }
        } else {
            runCatching { context.stopService(Intent(context, BackgroundKeepAliveService::class.java)) }
        }
    }
}
