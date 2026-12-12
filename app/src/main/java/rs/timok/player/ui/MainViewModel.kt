package rs.timok.player.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import rs.timok.player.data.remotesetup.RemoteEvent
import rs.timok.player.data.repo.ChannelRepository
import rs.timok.player.data.repo.GroupKey
import rs.timok.player.data.repo.PlaylistRepository
import rs.timok.player.data.settings.SettingsStore
import javax.inject.Inject

/** Channel to open fullscreen right after launch. */
data class StartChannel(val group: String, val streamId: Long)

@HiltViewModel
class MainViewModel @Inject constructor(
    private val playlists: PlaylistRepository,
    private val settings: SettingsStore,
    private val channelRepo: ChannelRepository,
    /** Self-update (sideload build); its dialog is shown above every screen. */
    val updates: rs.timok.player.data.update.UpdateManager,
    private val playback: rs.timok.player.player.PlaybackController,
    /** Programme reminders; their prompt is shown above every screen. */
    val reminders: rs.timok.player.data.reminder.ReminderManager,
    /** Parental control; its PIN prompt is shown above every screen. */
    val parental: rs.timok.player.data.parental.ParentalControl,
    /** Remote setup (sideload build): polls while the app is in the foreground. */
    val remote: rs.timok.player.data.remotesetup.RemoteSetup,
) : ViewModel() {

    /** Null while deciding; the splash screen stays up until then. */
    private val _startRoute = MutableStateFlow<String?>(null)
    val startRoute: StateFlow<String?> = _startRoute

    /** Last watched channel, opened fullscreen on top of the channel list once per launch. */
    private val _startChannel = MutableStateFlow<StartChannel?>(null)
    val startChannel: StateFlow<StartChannel?> = _startChannel

    init {
        viewModelScope.launch {
            val playlist = playlists.activePlaylistNow()
            if (playlist != null) {
                val (lastStream, lastGroup) = settings.lastWatched(playlist.id)
                // A locked last channel is not opened by itself: the list shows instead of a PIN prompt at power-on.
                lastStream?.takeUnless { parental.isChannelLocked(playlist.id, it) }
                    ?.let { id -> _startChannel.value = StartChannel(lastGroup ?: GroupKey.All.key, id) }
            }
            _startRoute.value = if (playlist == null) Routes.LOGIN else Routes.CHANNELS
        }
    }

    /** Every return to the screen (also after the box wakes up), not only a fresh start. */
    fun onForeground() {
        viewModelScope.launch { playlists.refreshIfStale() }
        updates.checkIfDue()
        if (remote.available && remoteJob?.isActive != true) {
            remoteJob = viewModelScope.launch { remote.runWhileForeground { accounts.value.isNotEmpty() } }
        }
    }

    /** Box in standby or another app in front: no remote polling until the app is back. */
    fun onBackground() {
        remoteJob?.cancel()
        remoteJob = null
    }

    private var remoteJob: kotlinx.coroutines.Job? = null

    fun consumeStartChannel() {
        _startChannel.value = null
    }

    // Channel number typed on the menus (channel list, movies, series...); same rules as in the player.

    private val _openChannel = MutableSharedFlow<StartChannel>(extraBufferCapacity = 1)
    /** Channel to open fullscreen for a typed number. */
    val openChannel: SharedFlow<StartChannel> = _openChannel

    private val _numberNotFound = MutableSharedFlow<String>(extraBufferCapacity = 1)
    /** Typed number that matches no channel. */
    val numberNotFound: SharedFlow<String> = _numberNotFound

    private val numberEntry = ChannelNumberEntry(
        scope = viewModelScope,
        channels = channelRepo,
        playlistId = { playlists.activePlaylistNow()?.id },
    ) { result ->
        when (result) {
            is NumberResult.Open -> _openChannel.tryEmit(StartChannel((result.group ?: GroupKey.All).key, result.streamId))
            NumberResult.Previous -> playback.previousChannel?.let { (id, g) -> _openChannel.tryEmit(StartChannel(g.key, id)) }
            is NumberResult.NotFound -> _numberNotFound.tryEmit(result.text)
        }
    }
    val numberInput: StateFlow<String> = numberEntry.input

    fun onDigit(digit: Int, eventTimeMs: Long) = numberEntry.onDigit(digit, eventTimeMs)

    fun clearNumber() = numberEntry.clear()

    /** Opens the typed channel; returns true when a number was pending. */
    fun commitNumber(): Boolean = numberEntry.commit()

    // Accounts (profiles).

    val accounts: StateFlow<List<rs.timok.player.data.db.PlaylistEntity>> =
        playlists.allPlaylists.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    val activeAccount: StateFlow<rs.timok.player.data.db.PlaylistEntity?> =
        playlists.activePlaylist.stateIn(viewModelScope, SharingStarted.Eagerly, null)

    private val _accountChanged = MutableSharedFlow<Unit>(extraBufferCapacity = 1)
    /** Another account is now active: screens restart from the channel list. */
    val accountChanged: SharedFlow<Unit> = _accountChanged

    fun switchAccount(id: Long) {
        if (id == activeAccount.value?.id) return
        viewModelScope.launch {
            // Stop first: the old account's stream must be closed before the new one opens (max connections).
            playback.resetForAccountSwitch()
            reminders.clearAll()
            playlists.switchTo(id)
            _accountChanged.tryEmit(Unit)
        }
    }

    /** A new account was signed in (it is active already), or the active one was removed while others remain. */
    fun onAccountChanged() {
        playback.resetForAccountSwitch()
        reminders.clearAll()
        _accountChanged.tryEmit(Unit)
    }

    // Remote setup results: a new account or server means starting over like a manual sign-in.

    private val _remoteNotice = MutableStateFlow<rs.timok.player.data.remotesetup.RemoteEvent?>(null)
    /** Message about the last remote command, shown above every screen until closed. */
    val remoteNotice: StateFlow<rs.timok.player.data.remotesetup.RemoteEvent?> = _remoteNotice

    private val _recreate = MutableSharedFlow<Unit>(extraBufferCapacity = 1)
    /** The language was changed remotely: the activity rebuilds itself, as after the choice in Settings. */
    val recreate: SharedFlow<Unit> = _recreate

    fun dismissRemoteNotice() {
        _remoteNotice.value = null
    }

    init {
        viewModelScope.launch {
            remote.events.collect { event ->
                when (event) {
                    is RemoteEvent.AccountAdded, RemoteEvent.ServerChanged, is RemoteEvent.AccountSwitched -> onAccountChanged()
                    is RemoteEvent.AccountRemoved -> if (event.wasActive) onAccountChanged()
                    is RemoteEvent.SettingsChanged -> if (event.recreate) _recreate.tryEmit(Unit)
                    is RemoteEvent.Failed -> Unit
                }
                _remoteNotice.value = event
            }
        }
    }
}
