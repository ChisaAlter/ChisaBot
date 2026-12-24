package cn.ayase.chisabot

import android.app.job.JobParameters
import android.app.job.JobService

/** 均衡后台策略的周期同步任务（每 15 分钟刷新会话；离线提醒仍由 UnifiedPush 负责）。 */
class BackgroundSyncJobService : JobService() {
    override fun onStartJob(params: JobParameters?): Boolean {
        val context = applicationContext
        val settings = PushPrefs.read(PushPrefs.prefs(context))
        if (!settings.enabled || settings.policy != BackgroundPolicy.Balanced) {
            return false
        }
        Thread {
            try {
                PushRegistrar.syncSession(context)
            } finally {
                runCatching { jobFinished(params, false) }
            }
        }.start()
        return true
    }

    override fun onStopJob(params: JobParameters?): Boolean = false
}
