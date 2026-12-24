package cn.ayase.chisabot.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import cn.ayase.chisabot.AppViewModel
import cn.ayase.chisabot.BackgroundPolicy
import cn.ayase.chisabot.BackgroundPolicyController
import cn.ayase.chisabot.PushNotifications
import cn.ayase.chisabot.PushPrefs
import cn.ayase.chisabot.PushRegistrar
import cn.ayase.chisabot.UnifiedPushClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Android 原生「推送与后台」设置：UnifiedPush 开关、三档后台策略、注册状态与测试。 */
@Composable
fun PushSettingsScreen(vm: AppViewModel) {
    val sky = LocalSky.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var settings by remember { mutableStateOf(PushPrefs.read(PushPrefs.prefs(context))) }
    var distributors by remember { mutableStateOf(UnifiedPushClient.queryDistributors(context)) }
    var message by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }

    fun refresh() {
        settings = PushPrefs.read(PushPrefs.prefs(context))
        distributors = UnifiedPushClient.queryDistributors(context)
    }

    fun enableWith(distributor: UnifiedPushClient.Distributor) {
        val prefs = PushPrefs.prefs(context)
        val token = settings.token?.takeIf { it.isNotBlank() } ?: UnifiedPushClient.newToken()
        prefs.edit()
            .putBoolean(PushPrefs.KEY_ENABLED, true)
            .putString(PushPrefs.KEY_DISTRIBUTOR, distributor.packageName)
            .putString(PushPrefs.KEY_TOKEN, token)
            .remove(PushPrefs.KEY_ENDPOINT)
            .remove(PushPrefs.KEY_DEVICE_ID)
            .remove(PushPrefs.KEY_ERROR)
            .apply()
        UnifiedPushClient.register(context, distributor.packageName, token)
        BackgroundPolicyController.apply(context)
        refresh()
        message = "已向 ${distributor.label} 请求注册，等待 endpoint…"
    }

    fun requestEnable() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            message = "需要通知权限才能接收离线推送。"
            return
        }
        if (distributors.isEmpty()) {
            message = "未检测到 UnifiedPush 分发器，请先安装 ntfy 等分发器应用。"
            return
        }
        if (distributors.size == 1) {
            enableWith(distributors[0])
        } else {
            message = "请选择要使用的 UnifiedPush 分发器："
        }
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            requestEnable()
        } else {
            message = "未授予通知权限，无法显示离线推送。"
        }
    }

    fun onToggle(next: Boolean) {
        if (next) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            ) {
                permissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            } else {
                requestEnable()
            }
            return
        }
        val current = settings
        if (!current.distributor.isNullOrBlank() && !current.token.isNullOrBlank()) {
            UnifiedPushClient.unregister(context, current.distributor, current.token)
        }
        val deviceId = current.deviceId
        PushPrefs.prefs(context).edit()
            .putBoolean(PushPrefs.KEY_ENABLED, false)
            .remove(PushPrefs.KEY_ENDPOINT)
            .remove(PushPrefs.KEY_DEVICE_ID)
            .remove(PushPrefs.KEY_ERROR)
            .apply()
        BackgroundPolicyController.apply(context)
        refresh()
        message = "已关闭离线推送。"
        if (!deviceId.isNullOrBlank()) {
            scope.launch {
                withContext(Dispatchers.IO) { PushRegistrar.unregisterDevice(context.applicationContext, deviceId) }
            }
        }
    }

    fun setPolicy(policy: BackgroundPolicy) {
        PushPrefs.prefs(context).edit().putString(PushPrefs.KEY_POLICY, policy.id).apply()
        BackgroundPolicyController.apply(context)
        refresh()
        message = "后台策略已切换为「${policy.label}」。"
    }

    LaunchedEffect(Unit) {
        PushNotifications.ensureChannels(context)
        refresh()
        while (true) {
            delay(1500)
            refresh()
        }
    }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .statusBarsPadding().navigationBarsPadding().padding(18.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(
                "← 返回",
                color = sky.accent,
                fontSize = 15.sp,
                modifier = Modifier.clip(RoundedCornerShape(10.dp)).clickable { vm.back() }.padding(6.dp),
            )
            Text("推送与后台", color = sky.ink1, fontSize = 20.sp, fontWeight = FontWeight.Bold)
        }

        Column(
            Modifier.fillMaxWidth().glass(sky, RoundedCornerShape(20.dp), level = 2).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("离线推送（UnifiedPush）", color = sky.ink1, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                    Text(
                        "默认关闭。开启后通过 UnifiedPush 分发器接收离线通知；推送不含回复正文，点击通知打开对应会话。",
                        color = sky.ink3,
                        fontSize = 12.5.sp,
                        lineHeight = 18.sp,
                    )
                }
                Switch(checked = settings.enabled, onCheckedChange = { onToggle(it) })
            }
            if (settings.enabled) {
                val distributorLabel = distributors.firstOrNull { it.packageName == settings.distributor }?.label
                    ?: settings.distributor
                    ?: "未选择"
                StatusLine("分发器", distributorLabel)
                StatusLine("Endpoint", settings.endpoint?.let { endpointHost(it) } ?: "等待分发器分配…")
                StatusLine("设备 ID", settings.deviceId ?: "尚未登记到服务器")
                settings.error?.let { StatusLine("状态", it, danger = true) }
                if (distributors.size > 1) {
                    Text("切换分发器", color = sky.ink2, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                    distributors.forEach { distributor ->
                        val selected = distributor.packageName == settings.distributor
                        Text(
                            "${if (selected) "● " else "○ "}${distributor.label}（${distributor.packageName}）",
                            color = if (selected) sky.accent else sky.ink2,
                            fontSize = 13.sp,
                            modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp))
                                .clickable { enableWith(distributor) }.padding(vertical = 6.dp, horizontal = 4.dp),
                        )
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    ActionChip("重新注册") {
                        val distributor = settings.distributor
                        val token = settings.token
                        if (!distributor.isNullOrBlank() && !token.isNullOrBlank()) {
                            UnifiedPushClient.register(context, distributor, token)
                            message = "已重新请求分发器注册。"
                        } else {
                            message = "请先选择分发器。"
                        }
                    }
                    ActionChip("发送测试通知") {
                        val posted = PushNotifications.postTest(context)
                        message = if (posted) "已发送本地测试通知。" else "通知被系统关闭或未授权。"
                    }
                }
            }
            if (message.isNotBlank()) {
                Text(message, color = sky.ink2, fontSize = 12.5.sp)
            }
        }

        Column(
            Modifier.fillMaxWidth().glass(sky, RoundedCornerShape(20.dp), level = 2).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text("后台策略（三档）", color = sky.ink1, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            BackgroundPolicy.entries.forEach { policy ->
                val selected = settings.policy == policy
                Column(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp))
                        .background(if (selected) sky.accentSoft else Color.Transparent)
                        .border(1.dp, if (selected) sky.accent else sky.ink4.copy(alpha = 0.3f), RoundedCornerShape(14.dp))
                        .clickable { setPolicy(policy) }
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Text(
                        "${if (selected) "● " else "○ "}${policy.label}",
                        color = if (selected) sky.accent else sky.ink1,
                        fontSize = 14.5.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    Text(policy.description, color = sky.ink3, fontSize = 12.5.sp, lineHeight = 18.sp)
                }
            }
        }

        Column(
            Modifier.fillMaxWidth().glass(sky, RoundedCornerShape(20.dp), level = 2).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text("系统与服务器", color = sky.ink1, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            Text(
                "服务端需设置 CHISABOT_PUSH_UNIFIEDPUSH_ENABLED=1 才能登记 UnifiedPush endpoint；推送默认不含正文，同一会话通知按 collapse-id 折叠。",
                color = sky.ink3,
                fontSize = 12.5.sp,
                lineHeight = 18.sp,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                ActionChip("系统通知设置") {
                    val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                        }
                    } else {
                        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
                    }.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    runCatching { context.startActivity(intent) }
                }
                ActionChip("网页设置") {
                    vm.openNshWebFallback("/settings/notifications?tab=channels", "通知设置")
                }
            }
        }
        Spacer(Modifier.height(12.dp))
    }
}

@Composable
private fun StatusLine(label: String, value: String, danger: Boolean = false) {
    val sky = LocalSky.current
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(label, color = sky.ink3, fontSize = 12.5.sp, modifier = Modifier.padding(end = 4.dp))
        Text(
            value,
            color = if (danger) sky.danger else sky.ink2,
            fontSize = 12.5.sp,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun ActionChip(label: String, onClick: () -> Unit) {
    val sky = LocalSky.current
    Text(
        label,
        color = sky.accent,
        fontSize = 13.sp,
        fontWeight = FontWeight.Medium,
        modifier = Modifier.clip(RoundedCornerShape(12.dp))
            .background(sky.accentSoft)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 8.dp),
    )
}

private fun endpointHost(endpoint: String): String = runCatching {
    val uri = Uri.parse(endpoint)
    val host = uri.host ?: return@runCatching endpoint.take(48)
    val path = uri.path.orEmpty()
    if (path.length > 12) "$host/…${path.takeLast(6)}" else "$host$path"
}.getOrDefault(endpoint.take(48))
