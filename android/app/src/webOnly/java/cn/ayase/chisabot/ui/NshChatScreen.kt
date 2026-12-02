package cn.ayase.chisabot.ui

import androidx.compose.runtime.Composable
import cn.ayase.chisabot.AppViewModel

/** 默认 WebView 构建变体的占位实现：无任何 `com.longbridge.nsh.*` 依赖，直接委托 `WebScreen`。 */
@Composable
fun NshChatScreen(vm: AppViewModel, @Suppress("UNUSED_PARAMETER") active: Boolean = true) {
    WebScreen(vm, "/", "ChisaBot")
}
