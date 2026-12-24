package cn.ayase.chisabot

import android.app.BroadcastOptions
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import java.util.UUID

/** UnifiedPush 分发器协议（AND_3.x 兼容 ntfy / NextPush / Sunup 等，不依赖 Google Play 服务）。 */
object UnifiedPushClient {
    const val ACTION_REGISTER = "org.unifiedpush.android.distributor.REGISTER"
    const val ACTION_UNREGISTER = "org.unifiedpush.android.distributor.UNREGISTER"
    const val ACTION_MESSAGE_ACK = "org.unifiedpush.android.distributor.MESSAGE_ACK"
    const val ACTION_NEW_ENDPOINT = "org.unifiedpush.android.connector.NEW_ENDPOINT"
    const val ACTION_MESSAGE = "org.unifiedpush.android.connector.MESSAGE"
    const val ACTION_REGISTRATION_FAILED = "org.unifiedpush.android.connector.REGISTRATION_FAILED"
    const val ACTION_UNREGISTERED = "org.unifiedpush.android.connector.UNREGISTERED"
    const val ACTION_TEMP_UNAVAILABLE = "org.unifiedpush.android.connector.TEMP_UNAVAILABLE"
    const val EXTRA_TOKEN = "token"
    const val EXTRA_ENDPOINT = "endpoint"
    const val EXTRA_BYTES_MESSAGE = "bytesMessage"
    const val EXTRA_MESSAGE = "message"
    const val EXTRA_ID = "id"
    const val EXTRA_APPLICATION = "application"
    const val EXTRA_FEATURES = "features"
    const val EXTRA_REASON = "reason"
    const val FEATURE_BYTES_MESSAGE = "org.unifiedpush.android.distributor.feature.BYTES_MESSAGE"

    data class Distributor(val packageName: String, val label: String)

    fun queryDistributors(context: Context): List<Distributor> {
        val pm = context.packageManager
        val intent = Intent(ACTION_REGISTER)
        val resolved = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.queryBroadcastReceivers(intent, PackageManager.ResolveInfoFlags.of(0L))
        } else {
            @Suppress("DEPRECATION")
            pm.queryBroadcastReceivers(intent, 0)
        }
        val seen = LinkedHashSet<String>()
        val out = ArrayList<Distributor>()
        for (info in resolved) {
            val pkg = info.activityInfo?.packageName ?: continue
            if (pkg == context.packageName || !seen.add(pkg)) continue
            val label = runCatching { info.loadLabel(pm).toString().ifBlank { pkg } }.getOrDefault(pkg)
            out.add(Distributor(pkg, label))
        }
        return out
    }

    fun newToken(): String = UUID.randomUUID().toString()

    fun register(context: Context, distributorPackage: String, token: String) {
        val intent = Intent(ACTION_REGISTER).apply {
            `package` = distributorPackage
            putExtra(EXTRA_TOKEN, token)
            putExtra(EXTRA_APPLICATION, context.packageName)
            putStringArrayListExtra(EXTRA_FEATURES, arrayListOf(FEATURE_BYTES_MESSAGE))
        }
        send(context, intent)
    }

    fun unregister(context: Context, distributorPackage: String, token: String) {
        val intent = Intent(ACTION_UNREGISTER).apply {
            `package` = distributorPackage
            putExtra(EXTRA_TOKEN, token)
        }
        send(context, intent)
    }

    fun ack(context: Context, distributorPackage: String, token: String, id: String) {
        if (id.isBlank()) return
        val intent = Intent(ACTION_MESSAGE_ACK).apply {
            `package` = distributorPackage
            putExtra(EXTRA_TOKEN, token)
            putExtra(EXTRA_ID, id)
        }
        send(context, intent)
    }

    private fun send(context: Context, intent: Intent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val options = BroadcastOptions.makeBasic().setShareIdentityEnabled(true).toBundle()
            context.sendBroadcast(intent, null, options)
        } else {
            context.sendBroadcast(intent)
        }
    }
}
