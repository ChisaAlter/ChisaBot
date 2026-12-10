package cn.ayase.chisabot.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import cn.ayase.chisabot.R

/**
 * 统一的聊天恢复覆盖层：复用 SkyBackground 与磨砂玻璃卡片，
 * 用于 NSH 运行期异常、WebScreen 缺失服务器源站及网络/HTTP 主框架加载失败。
 */
@Composable
fun ChatRecoveryOverlay(
    message: String,
    onSwitchServer: () -> Unit,
    modifier: Modifier = Modifier,
    title: String? = null,
    primaryActionLabel: String? = null,
    onPrimaryAction: (() -> Unit)? = null,
    secondaryActionLabel: String? = null,
    onSecondaryAction: (() -> Unit)? = null,
    switchServerLabel: String = stringResource(R.string.recovery_action_switch_server),
) {
    val sky = LocalSky.current
    val pillShape = RoundedCornerShape(23.dp)
    SkyBackground(modifier = modifier, showClouds = true) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .systemBarsPadding()
                .padding(24.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Column(
                modifier = Modifier
                    .widthIn(max = 360.dp)
                    .fillMaxWidth()
                    .glass(sky, RoundedCornerShape(22.dp), level = 2)
                    .padding(horizontal = 22.dp, vertical = 24.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                if (!title.isNullOrBlank()) {
                    Text(
                        text = title,
                        color = sky.ink1,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.SemiBold,
                        textAlign = TextAlign.Center,
                    )
                }
                Text(
                    text = message,
                    color = if (title.isNullOrBlank()) sky.ink1 else sky.ink2,
                    fontSize = 14.5.sp,
                    lineHeight = 22.sp,
                    textAlign = TextAlign.Center,
                )
                Spacer(Modifier.height(4.dp))
                val hasPrimary = !primaryActionLabel.isNullOrBlank() && onPrimaryAction != null
                if (hasPrimary) {
                    Button(
                        onClick = onPrimaryAction!!,
                        modifier = Modifier.fillMaxWidth().height(46.dp),
                        shape = pillShape,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = sky.accent,
                            contentColor = Color.White,
                        ),
                    ) {
                        Text(primaryActionLabel!!, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                    }
                    if (!secondaryActionLabel.isNullOrBlank() && onSecondaryAction != null) {
                        OutlinedButton(
                            onClick = onSecondaryAction,
                            modifier = Modifier.fillMaxWidth().height(46.dp),
                            shape = pillShape,
                            border = BorderStroke(1.dp, sky.accent.copy(alpha = 0.55f)),
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = sky.ink1),
                        ) {
                            Text(secondaryActionLabel, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                        }
                    }
                    TextButton(
                        onClick = onSwitchServer,
                        modifier = Modifier.fillMaxWidth(),
                        colors = ButtonDefaults.textButtonColors(contentColor = sky.ink2),
                    ) {
                        Text(switchServerLabel, fontSize = 14.sp)
                    }
                } else {
                    Button(
                        onClick = onSwitchServer,
                        modifier = Modifier.fillMaxWidth().height(46.dp),
                        shape = pillShape,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = sky.accent,
                            contentColor = Color.White,
                        ),
                    ) {
                        Text(switchServerLabel, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                    }
                }
            }
        }
    }
}

/**
 * 会话静默续期覆盖层：在 `recoverLogin()` 刷新会话 Cookie 期间遮盖原始 401 / `/login` 页面。
 */
@Composable
fun ChatRenewalOverlay(
    message: String,
    modifier: Modifier = Modifier,
) {
    val sky = LocalSky.current
    SkyBackground(modifier = modifier, showClouds = true) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .systemBarsPadding()
                .padding(24.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            CircularProgressIndicator(
                modifier = Modifier.size(32.dp),
                color = sky.accent,
                strokeWidth = 3.dp,
            )
            Spacer(Modifier.height(16.dp))
            Text(
                text = message,
                color = sky.ink1,
                fontSize = 15.sp,
                textAlign = TextAlign.Center,
            )
        }
    }
}
