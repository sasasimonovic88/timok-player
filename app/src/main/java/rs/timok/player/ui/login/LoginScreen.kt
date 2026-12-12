package rs.timok.player.ui.login

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.Text
import rs.timok.player.R
import rs.timok.player.ui.components.TvButton
import rs.timok.player.ui.components.TvTextField
import rs.timok.player.ui.theme.Brand

@Composable
fun LoginScreen(
    onSignedIn: () -> Unit,
    /** Set when adding another account: Back returns, and the screen says it is a new account. */
    onBack: (() -> Unit)? = null,
    vm: LoginViewModel = hiltViewModel(),
) {
    if (onBack != null) androidx.activity.compose.BackHandler(onBack = onBack)
    val state by vm.state.collectAsStateWithLifecycle()
    val firstField = remember { FocusRequester() }
    val buttonFocus = remember { FocusRequester() }

    LaunchedEffect(state.done) { if (state.done) onSignedIn() }
    LaunchedEffect(Unit) { firstField.requestFocus() }
    val deviceCode by vm.deviceCode.collectAsStateWithLifecycle()
    androidx.compose.runtime.DisposableEffect(Unit) {
        vm.setWaiting(true)
        onDispose { vm.setWaiting(false) }
    }

    Box(Modifier.fillMaxSize().background(Brand.Background), contentAlignment = Alignment.Center) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(56.dp)) {
        Column(
            Modifier.width(520.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Image(
                painter = painterResource(R.drawable.logo),
                contentDescription = null,
                modifier = Modifier.size(96.dp),
            )
            Text(stringResource(R.string.brand_name), style = MaterialTheme.typography.headlineMedium, color = Brand.TextPrimary)
            Text(stringResource(if (onBack != null) R.string.login_add_subtitle else R.string.login_subtitle), style = MaterialTheme.typography.bodyMedium, color = Brand.TextSecondary)
            Spacer(Modifier.height(4.dp))

            if (!state.serverLocked) {
                TvTextField(
                    value = state.server,
                    onValueChange = vm::onServer,
                    label = stringResource(R.string.login_server),
                    keyboardType = KeyboardType.Uri,
                    modifier = Modifier.focusRequester(firstField),
                )
            }
            TvTextField(
                value = state.username,
                onValueChange = vm::onUsername,
                label = stringResource(R.string.login_username),
                modifier = if (state.serverLocked) Modifier.focusRequester(firstField) else Modifier,
            )
            TvTextField(
                value = state.password,
                onValueChange = vm::onPassword,
                label = stringResource(R.string.login_password),
                password = true,
                imeAction = ImeAction.Done,
                onImeAction = { buttonFocus.requestFocus() },
            )

            state.error?.let {
                Text(it, color = Brand.Error, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(top = 4.dp))
            }

            TvButton(
                text = stringResource(if (state.loading) R.string.login_in_progress else R.string.login_button),
                onClick = vm::signIn,
                enabled = !state.loading,
                modifier = Modifier.focusRequester(buttonFocus).padding(top = 6.dp),
            )
            if (state.loading) {
                Text(stringResource(R.string.loading_channels), color = Brand.TextSecondary, style = MaterialTheme.typography.bodySmall)
            }
        }
        // Whoever is stuck here can reach support without knowing the contact, and read out the device code.
        SupportCard(deviceCode)
      }
    }
}

/**
 * Telegram QR for support, the same code as on the About page, and the device code for remote setup.
 * Not focusable: it is scanned with a phone.
 */
@Composable
private fun SupportCard(deviceCode: String?) {
    Column(
        Modifier
            .width(230.dp)
            .background(Color(0xFF131D2E), RoundedCornerShape(12.dp))
            .padding(horizontal = 18.dp, vertical = 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(
            stringResource(R.string.login_support_hint),
            style = MaterialTheme.typography.bodySmall,
            color = Brand.TextSecondary,
            textAlign = TextAlign.Center,
        )
        // White margin around the code helps phone cameras lock on from the couch.
        Box(Modifier.background(Color.White, RoundedCornerShape(8.dp)).padding(6.dp)) {
            Image(painterResource(R.drawable.qr_telegram), contentDescription = null, modifier = Modifier.size(150.dp))
        }
        Text(stringResource(R.string.about_telegram), style = MaterialTheme.typography.titleSmall, color = Brand.TextPrimary, textAlign = TextAlign.Center)
        Text(stringResource(R.string.about_telegram_link), style = MaterialTheme.typography.bodySmall, color = Brand.Accent)
        if (deviceCode != null) {
            Box(Modifier.padding(vertical = 2.dp).width(160.dp).height(1.dp).background(Color.White.copy(alpha = 0.12f)))
            Text(stringResource(R.string.remote_code_label), style = MaterialTheme.typography.bodySmall, color = Brand.TextSecondary)
            Text(
                rs.timok.player.data.remotesetup.formatDeviceCode(deviceCode),
                style = MaterialTheme.typography.headlineSmall,
                color = Brand.TextPrimary,
                fontFamily = androidx.compose.ui.text.font.FontFamily.Monospace,
                letterSpacing = androidx.compose.ui.unit.TextUnit(2f, androidx.compose.ui.unit.TextUnitType.Sp),
            )
            Text(
                stringResource(R.string.remote_code_hint),
                style = MaterialTheme.typography.bodySmall,
                color = Brand.TextSecondary,
                textAlign = TextAlign.Center,
            )
        }
    }
}
