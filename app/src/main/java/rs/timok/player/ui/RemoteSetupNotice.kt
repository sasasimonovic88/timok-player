package rs.timok.player.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.Text
import kotlinx.coroutines.delay
import rs.timok.player.R
import rs.timok.player.data.remotesetup.RemoteEvent
import rs.timok.player.domain.SourceException
import rs.timok.player.ui.components.TvButton
import rs.timok.player.ui.components.userMessage
import rs.timok.player.ui.player.glassHighlight
import rs.timok.player.ui.player.glassTint
import rs.timok.player.ui.player.panelShape
import rs.timok.player.ui.theme.Brand

/** Result of a remote setup command, above any screen; closes by itself after a minute. */
@Composable
fun RemoteSetupNotice(event: RemoteEvent, onDismiss: () -> Unit) {
    val context = LocalContext.current
    val okFocus = remember { FocusRequester() }
    LaunchedEffect(event) {
        delay(AUTO_CLOSE_MS)
        onDismiss()
    }
    val failed = event is RemoteEvent.Failed
    val message = when (event) {
        is RemoteEvent.AccountAdded -> stringResource(R.string.remote_done_account, event.name)
        RemoteEvent.ServerChanged -> stringResource(R.string.remote_done_server)
        is RemoteEvent.AccountSwitched -> stringResource(R.string.remote_done_switched, event.name)
        is RemoteEvent.AccountRemoved -> stringResource(R.string.remote_done_removed, event.name)
        is RemoteEvent.SettingsChanged -> stringResource(R.string.remote_done_settings)
        is RemoteEvent.Failed -> (event.error as? SourceException)?.userMessage(context) ?: stringResource(R.string.remote_failed_other)
    }
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(
            Modifier
                .width(560.dp)
                .clip(panelShape)
                .background(Brand.Background)
                .background(glassTint)
                .background(glassHighlight)
                .border(1.dp, Color.White.copy(alpha = 0.14f), panelShape)
                .padding(28.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Image(painterResource(R.drawable.logo), contentDescription = null, modifier = Modifier.size(56.dp))
            Text(
                stringResource(if (failed) R.string.remote_failed_title else R.string.remote_done_title),
                style = MaterialTheme.typography.titleLarge,
                color = if (failed) Brand.Error else Brand.Accent,
                textAlign = TextAlign.Center,
            )
            Text(message, color = Brand.TextPrimary, textAlign = TextAlign.Center)
            TvButton(stringResource(R.string.remote_ok), onDismiss, Modifier.focusRequester(okFocus).padding(top = 4.dp))
        }
    }
    LaunchedEffect(Unit) { runCatching { okFocus.requestFocus() } }
}

private const val AUTO_CLOSE_MS = 60_000L
