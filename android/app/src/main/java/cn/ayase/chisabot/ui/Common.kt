package cn.ayase.chisabot.ui

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * 异步按钮（状态机：idle → 进行中 → 成功 ✓ 约 1.5 秒复原，或失败 ✕ 可重试）。
 * 宽度固定（fillMaxWidth 或外部给定），至少显示 300ms 进行中，避免一闪。
 */
enum class BtnState { Idle, Pending, Done, Failed }

@Composable
fun AsyncButton(
    label: String,
    pendingLabel: String,
    doneLabel: String,
    modifier: Modifier = Modifier,
    primary: Boolean = true,
    enabled: Boolean = true,
    /** true = 成功，false = 失败，null = 用户中途取消（如关掉扫码页）：直接回 idle，不闪「失败」。 */
    action: suspend () -> Boolean?,
) {
    val sky = LocalSky.current
    val scope = rememberCoroutineScope()
    var state by remember { mutableStateOf(BtnState.Idle) }
    val bg by animateColorAsState(
        when (state) {
            BtnState.Done -> sky.success
            BtnState.Failed -> sky.danger
            else -> if (primary) sky.accent else sky.glass2
        }, tween(200), label = "bg",
    )
    val fg = if (primary || state == BtnState.Done || state == BtnState.Failed) Color.White else sky.ink1
    Box(
        modifier
            .height(46.dp)
            .clip(RoundedCornerShape(23.dp))
            .background(if (enabled || state != BtnState.Idle) bg else bg.copy(alpha = 0.45f))
            .clickable(enabled = enabled && state != BtnState.Pending, role = Role.Button) {
                scope.launch {
                    state = BtnState.Pending
                    val started = System.currentTimeMillis()
                    val result = runCatching { action() }
                    val wait = 300 - (System.currentTimeMillis() - started)
                    if (wait > 0) delay(wait)
                    state = if (result.isFailure || result.getOrNull() == false) BtnState.Failed
                        else if (result.getOrNull() == true) BtnState.Done else BtnState.Idle
                    if (state != BtnState.Idle) {
                        delay(if (state == BtnState.Done) 1500 else 2200)
                        if (state != BtnState.Pending) state = BtnState.Idle
                    }
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        AnimatedContent(state, transitionSpec = { fadeIn(tween(180)) togetherWith fadeOut(tween(150)) }, label = "btn") { s ->
            Row(verticalAlignment = Alignment.CenterVertically) {
                when (s) {
                    BtnState.Pending -> CircularProgressIndicator(Modifier.size(16.dp), color = fg, strokeWidth = 2.dp)
                    BtnState.Done -> Text("✓", color = fg, fontWeight = FontWeight.Bold)
                    BtnState.Failed -> Text("✕", color = fg, fontWeight = FontWeight.Bold)
                    BtnState.Idle -> Unit
                }
                if (s != BtnState.Idle) Spacer(Modifier.width(8.dp))
                Text(
                    when (s) { BtnState.Idle -> label; BtnState.Pending -> pendingLabel; BtnState.Done -> doneLabel; BtnState.Failed -> "失败，点此重试" },
                    color = fg, fontSize = 15.sp, fontWeight = FontWeight.Medium,
                )
            }
        }
    }
}
