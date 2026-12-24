package cn.ayase.chisabot

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.lifecycleScope
import cn.ayase.chisabot.ui.ChisaTheme
import cn.ayase.chisabot.ui.LoginScreen
import cn.ayase.chisabot.ui.NshChatScreen
import cn.ayase.chisabot.ui.PushSettingsScreen
import cn.ayase.chisabot.ui.SkyBackground
import cn.ayase.chisabot.ui.WebScreen
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Android 壳复用桌面端同一套 React 前端的手机布局。
 * 原生层只承接服务器登录、扫码、系统文件/权限和更新，登录状态沿用原有 CookieManager。
 */
class MainActivity : ComponentActivity() {

    private val vm: AppViewModel by viewModels()
    private lateinit var updater: Updater
    private var pairPrompt by mutableStateOf<Pairing.Link?>(null)
    private var confirmLogout by mutableStateOf(false)
    private var onScanned: ((String?) -> Unit)? = null

    private val scanner = registerForActivityResult(ScanContract()) { result ->
        onScanned?.invoke(result.contents)
        onScanned = null
    }

    fun scan(callback: (String?) -> Unit) {
        onScanned = callback
        scanner.launch(
            ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setPrompt("扫描网页「设置 → 设备 → 绑定手机」里的二维码")
                .setBeepEnabled(false).setOrientationLocked(false),
        )
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.auto(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.auto(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT),
        )
        updater = Updater(this)
        PushNotifications.ensureChannels(this)
        BackgroundPolicyController.apply(this)
        vm.start()
        setContent {
            // 外观（设置 → 外观）：跟随系统 / 浅色 / 深色；状态栏 / 导航栏图标颜色跟着变
            val dark = when (vm.themeMode) { "light" -> false; "dark" -> true; else -> isSystemInDarkTheme() }
            androidx.compose.runtime.LaunchedEffect(dark) {
                val bar = if (dark) SystemBarStyle.dark(android.graphics.Color.TRANSPARENT) else SystemBarStyle.light(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT)
                enableEdgeToEdge(statusBarStyle = bar, navigationBarStyle = bar)
            }
            ChisaTheme(dark = dark) {
                // 全屏不透明 WebScreen 正常态下完全遮挡底层，无需常驻 3 个 60dp 模糊云朵离屏纹理。
                SkyBackground(showClouds = vm.screen is Screen.Login) { App() }
            }
        }
        if (savedInstanceState == null) {
            // 避开冷启动首屏加载峰值，待 WebView 首屏稳态后再静默检查更新。
            lifecycleScope.launch {
                delay(3_000)
                updater.check(silent = true)
            }
            handleIntent(intent)
        }
    }

    override fun onResume() {
        super.onResume()
        PushRuntime.foreground = true
        BackgroundPolicyController.apply(this)
        updater.onResume()
    }

    override fun onPause() {
        PushRuntime.foreground = false
        super.onPause()
    }

    override fun onDestroy() {
        PushRuntime.foreground = false
        if (::updater.isInitialized) updater.close()
        super.onDestroy()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    /** 桌面图标长按、扫码绑定（chisabot://pair）、Bot/会话深链（chisabot://agent|channel/<id>）以及系统分享（ACTION_SEND）。 */
    private fun handleIntent(intent: Intent?) {
        when (intent?.action) {
            ACTION_SERVER -> vm.switchServer()
            ACTION_LOGOUT -> confirmLogout = true
            ACTION_CHECK_UPDATE -> checkUpdate()
            ACTION_PUSH_SETTINGS -> vm.openPushSettings()
            Intent.ACTION_VIEW -> intent.data?.toString()?.let { text ->
                val deepLink = DeepLinks.parse(text)
                if (deepLink != null) {
                    vm.openWebDeepLink(deepLink.toWebPath())
                    return
                }
                when (val r = Pairing.inspect(text)) {
                    is Pairing.Result.Ok -> pairPrompt = r.link
                    is Pairing.Result.Bad -> Toast.makeText(this, r.reason, Toast.LENGTH_LONG).show()
                }
            }
            Intent.ACTION_SEND -> {
                val mime = intent.type.orEmpty().lowercase()
                val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
                val body = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
                val combinedText = listOf(subject, body).filter { it.isNotEmpty() }.joinToString("\n").takeIf { it.isNotEmpty() }
                val streamUri = if (mime.startsWith("image/")) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                    } else {
                        @Suppress("DEPRECATION")
                        intent.getParcelableExtra(Intent.EXTRA_STREAM)
                    }
                } else null
                if (combinedText != null || streamUri != null) {
                    vm.receiveSharedContent(combinedText, streamUri)
                }
            }
        }
    }

    fun checkUpdate() = updater.check(silent = false)

    @Composable
    private fun App() {
        val screen = vm.screen
        val useWebFallbackForBots = shouldUseWebFallbackForBots(
            nshEnabled = BuildConfig.NSH_ENABLED,
            healthState = vm.nshHealthState,
            webFallbackActive = vm.nshWebFallbackActive,
        )
        val keepNshAlive = shouldKeepNshLayerAlive(
            nshEnabled = BuildConfig.NSH_ENABLED,
            stack = vm.stack,
            healthState = vm.nshHealthState,
            webFallbackActive = vm.nshWebFallbackActive,
        )
        BackHandler(enabled = vm.stack.size > 1) { vm.back() }
        Box(Modifier.fillMaxSize()) {
            if (keepNshAlive) {
                key(vm.origin(), vm.nshSessionEpoch) {
                    NshChatScreen(vm, active = screen is Screen.Bots)
                }
            }
            AnimatedContent(
                targetState = screen,
                transitionSpec = {
                    val forward = vm.stack.size >= 2 && targetState == vm.stack.last() && initialState != targetState && targetState !is Screen.Login && targetState !is Screen.Bots
                    if (forward) (slideInHorizontally(tween(260)) { it / 6 } + fadeIn(tween(220))) togetherWith fadeOut(tween(160))
                    else fadeIn(tween(220)) togetherWith (slideOutHorizontally(tween(240)) { it / 6 } + fadeOut(tween(180)))
                },
                label = "screen",
            ) { s ->
                when (s) {
                    Screen.Login -> LoginScreen(vm, this@MainActivity)
                    Screen.Bots -> if (useWebFallbackForBots) WebScreen(vm, "/", "ChisaBot") else Box(Modifier.fillMaxSize())
                    Screen.Settings -> WebScreen(vm, "/settings", "设置")
                    Screen.PushSettings -> PushSettingsScreen(vm)
                    is Screen.Web -> WebScreen(vm, s.path, s.title)
                }
            }
        }
        pairPrompt?.let { link ->
            AlertDialog(
                onDismissRequest = { pairPrompt = null },
                title = { Text("绑定这台手机？") },
                text = { Text("将这台手机绑定到\n${link.server}\n\n绑定后会登录到生成二维码的账号，并出现在它的设备列表里。只在你自己刚生成二维码时继续。") },
                confirmButton = {
                    TextButton(onClick = {
                        pairPrompt = null
                        Toast.makeText(this, "正在绑定…", Toast.LENGTH_SHORT).show()
                        lifecycleScope.launch {
                            runCatching { vm.pair(link) }
                                .onSuccess { vm.enterApp() }
                                .onFailure { Toast.makeText(this@MainActivity, it.message ?: "绑定失败", Toast.LENGTH_LONG).show() }
                        }
                    }) { Text("绑定") }
                },
                dismissButton = { TextButton(onClick = { pairPrompt = null }) { Text("取消") } },
            )
        }
        if (confirmLogout) {
            AlertDialog(
                onDismissRequest = { confirmLogout = false },
                title = { Text("退出登录？") },
                text = { Text("这台手机会退出 ${vm.origin() ?: "服务器"}，扫码绑定也会解除。") },
                confirmButton = { TextButton(onClick = { confirmLogout = false; vm.logout() }) { Text("退出") } },
                dismissButton = { TextButton(onClick = { confirmLogout = false }) { Text("取消") } },
            )
        }
    }

    companion object {
        const val ACTION_SERVER = "cn.ayase.chisabot.SERVER"
        const val ACTION_LOGOUT = "cn.ayase.chisabot.LOGOUT"
        const val ACTION_CHECK_UPDATE = "cn.ayase.chisabot.CHECK_UPDATE"
        const val ACTION_PUSH_SETTINGS = "cn.ayase.chisabot.PUSH_SETTINGS"
    }
}
