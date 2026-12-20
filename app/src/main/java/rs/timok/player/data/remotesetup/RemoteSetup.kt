package rs.timok.player.data.remotesetup

import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import rs.timok.player.BuildConfig
import rs.timok.player.data.log.ErrorLog
import rs.timok.player.data.repo.PlaylistRepository
import rs.timok.player.domain.SourceException
import java.security.SecureRandom
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton

/** What a remote command did, shown on the TV. */
sealed interface RemoteEvent {
    data class AccountAdded(val name: String) : RemoteEvent
    data object ServerChanged : RemoteEvent
    data class AccountSwitched(val name: String) : RemoteEvent
    /** [wasActive]: another account took its place, so screens start over. */
    data class AccountRemoved(val name: String, val wasActive: Boolean) : RemoteEvent
    /** [recreate]: the language changed, the activity must be rebuilt. */
    data class SettingsChanged(val recreate: Boolean) : RemoteEvent
    /** [error] is the source error when there is one (wrong password, no network...), for the usual message. */
    data class Failed(val error: Throwable?) : RemoteEvent
}

/**
 * Remote setup (sideload build): support can manage accounts, change settings, refresh, offer an update, read
 * the error log of this TV and show a message on it.
 *
 * The device registers with the "timok-api" Worker ([BuildConfig.REMOTE_URL]) and gets a short code shown on the
 * sign-in screen and in Settings. Commands carrying account data are encrypted by the admin page with this
 * device's public key ([DeviceKeys]); the others only name an account the TV reports or carry settings
 * ([RemoteSettings]). The device polls while the app is open, applies commands through the same code as the
 * Settings screen and reports the outcome. Besides the model and app version it sends the server address, user
 * name and label of its accounts (never passwords), its settings and a short device description; after a crash it
 * sends the error log by itself. Nothing at all while the switch is off.
 *
 * Account data is never logged and never stored outside the normal account table.
 */
@Singleton
class RemoteSetup @Inject constructor(
    @ApplicationContext context: Context,
    private val okHttp: OkHttpClient,
    private val playlists: PlaylistRepository,
    private val remoteSettings: RemoteSettings,
    private val updates: rs.timok.player.data.update.UpdateManager,
) {
    val available: Boolean = BuildConfig.REMOTE_URL.isNotBlank()

    private val prefs = context.getSharedPreferences("remote_setup", Context.MODE_PRIVATE)
    private val keys = DeviceKeys(prefs)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val json = Json { ignoreUnknownKeys = true }
    private val mutex = Mutex()

    private val _code = MutableStateFlow(prefs.getString(KEY_CODE, null))
    /** Six-character device code, null until the first registration succeeded. */
    val code: StateFlow<String?> = _code

    private val _enabled = MutableStateFlow(prefs.getBoolean(KEY_ENABLED, true))
    /** "Allow remote setup"; on by default so a TV nobody signed in on yet can be helped. */
    val enabled: StateFlow<Boolean> = _enabled

    private val _events = MutableSharedFlow<RemoteEvent>(extraBufferCapacity = 4)
    val events: SharedFlow<RemoteEvent> = _events

    private val _message = MutableStateFlow(prefs.getString(KEY_MESSAGE, null))
    /**
     * A message from support (e.g. "your subscription ends in 3 days"), shown above every screen until the viewer
     * closes it. Kept in prefs, so a message that arrived just before the app was closed shows at the next start.
     */
    val message: StateFlow<String?> = _message

    fun dismissMessage() {
        prefs.edit().remove(KEY_MESSAGE).apply()
        _message.value = null
    }

    /** Screens where someone is likely waiting for a remote setup (sign-in) ask for quick polling. */
    private val fastRequests = MutableStateFlow(0)

    fun setEnabled(on: Boolean) {
        prefs.edit().putBoolean(KEY_ENABLED, on).apply()
        _enabled.value = on
        // The admin page shows whether a device accepts commands; tell the server right away.
        scope.launch { mutex.withLock { runCatching { register(force = true) } } }
    }

    fun requestFastPolling(on: Boolean) = fastRequests.update { (it + if (on) 1 else -1).coerceAtLeast(0) }

    /**
     * Runs while the app is in the foreground: registers when due, then polls. Quick (30 s) while a sign-in
     * screen is open or no account exists, for the first 20 minutes; slower afterwards and every 15 minutes
     * otherwise, to stay well inside the free KV read quota.
     */
    suspend fun runWhileForeground(hasAccount: () -> Boolean) {
        if (!available) return
        var fastSince: Long? = null
        var first = true
        while (true) {
            mutex.withLock {
                runCatching { register(force = false) }.onFailure { Log.w(TAG, "Register failed: ${it.javaClass.simpleName}") }
                if (first) runCatching { sendCrashLog() }.onFailure { Log.w(TAG, "Crash log failed: ${it.javaClass.simpleName}") }
                runCatching { pollOnce() }.onFailure { Log.w(TAG, "Poll failed: ${it.javaClass.simpleName}") }
            }
            first = false
            val fast = fastRequests.value > 0 || !hasAccount()
            val now = SystemClock.elapsedRealtime()
            fastSince = if (fast) fastSince ?: now else null
            val interval = when {
                // Support is at work on this TV: the next command usually follows within minutes.
                now < busyUntil -> FAST_POLL_MS
                !fast -> SLOW_POLL_MS
                now - fastSince!! < FAST_WINDOW_MS -> FAST_POLL_MS
                else -> WAITING_POLL_MS
            }
            // Wake early when a sign-in screen opens, the switch changes or an account changes (the admin page
            // always shows the TV's current accounts).
            withTimeoutOrNull(interval) { merge(fastRequests.drop(1), _enabled.drop(1), accountChanges()).first() }
        }
    }

    /** Until when (elapsed realtime) to poll quickly after a command arrived. */
    private var busyUntil = 0L

    private fun accountChanges() = combine(playlists.allPlaylists, playlists.activePlaylist) { all, active ->
        all.map { Triple(it.server, it.username, it.name) } to active?.id
    }.distinctUntilChanged().drop(1)

    /** Server, user name and label of every account (never the password), only while remote setup is allowed. */
    private suspend fun accountsJson(): JsonArray {
        if (!_enabled.value) return JsonArray(emptyList())
        val activeId = playlists.activePlaylistNow()?.id
        return buildJsonArray {
            playlists.allPlaylists.first().take(MAX_ACCOUNTS).forEach { p ->
                add(buildJsonObject {
                    put("server", p.server)
                    put("username", p.username)
                    put("name", p.name)
                    put("active", p.id == activeId)
                })
            }
        }
    }

    private suspend fun register(force: Boolean) = withContext(Dispatchers.IO) {
        val id = prefs.getString(KEY_ID, null) ?: UUID.randomUUID().toString().also { prefs.edit().putString(KEY_ID, it).apply() }
        val secret = prefs.getString(KEY_SECRET, null) ?: newSecret().also { prefs.edit().putString(KEY_SECRET, it).apply() }
        val accounts = accountsJson()
        val on = _enabled.value
        val settings = if (on) remoteSettings.snapshot() else JsonObject(emptyMap())
        val info = if (on) remoteSettings.deviceInfo() else JsonObject(emptyMap())
        // Only a hash is kept, to notice changes without storing the data a second time.
        val accountsHash = sha256("$accounts|$settings|$info")
        val due = force || _code.value == null || prefs.getString(KEY_ACCOUNTS_HASH, null) != accountsHash ||
            System.currentTimeMillis() - prefs.getLong(KEY_REGISTERED_AT, 0) > REGISTER_INTERVAL_MS ||
            prefs.getInt(KEY_REGISTERED_VERSION, 0) != BuildConfig.VERSION_CODE ||
            prefs.getBoolean(KEY_REGISTERED_REMOTE, true) != _enabled.value
        if (!due) return@withContext
        val body = buildJsonObject {
            put("id", id)
            put("secret", secret)
            put("publicKey", keys.publicKeyBase64())
            put("model", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
            put("version", BuildConfig.VERSION_NAME)
            put("remote", _enabled.value)
            put("accounts", accounts)
            put("settings", settings)
            put("info", info)
            put("epgOptions", if (on) remoteSettings.epgOptions() else JsonArray(emptyList()))
        }
        val code = post("/api/register", body, bearer = null) { status, text ->
            when (status) {
                200 -> json.parseToJsonElement(text).jsonObject["code"]?.jsonPrimitive?.content
                // Another device took this id, or the record is not ours: start over as a new device.
                403 -> {
                    prefs.edit().remove(KEY_ID).remove(KEY_SECRET).remove(KEY_CODE).apply()
                    _code.value = null
                    null
                }
                else -> error("HTTP $status")
            }
        } ?: return@withContext
        prefs.edit()
            .putString(KEY_CODE, code)
            .putLong(KEY_REGISTERED_AT, System.currentTimeMillis())
            .putInt(KEY_REGISTERED_VERSION, BuildConfig.VERSION_CODE)
            .putBoolean(KEY_REGISTERED_REMOTE, _enabled.value)
            .putString(KEY_ACCOUNTS_HASH, accountsHash)
            .apply()
        _code.value = code
    }

    private suspend fun pollOnce() {
        if (!_enabled.value) return
        val id = prefs.getString(KEY_ID, null) ?: return
        val secret = prefs.getString(KEY_SECRET, null) ?: return
        val commands = withContext(Dispatchers.IO) {
            val request = Request.Builder().url(BuildConfig.REMOTE_URL.trimEnd('/') + "/api/poll?device=$id")
                .header("Authorization", "Bearer $secret")
                .header("Cache-Control", "no-cache")
                .build()
            okHttp.newCall(request).execute().use { response ->
                when (response.code) {
                    204 -> null
                    200 -> json.parseToJsonElement(response.body!!.string()).jsonObject["commands"]?.jsonArray
                    // Deleted on the admin page: register again now, which gives a new code.
                    410 -> {
                        prefs.edit().remove(KEY_CODE).apply()
                        _code.value = null
                        null
                    }
                    else -> error("HTTP ${response.code}")
                }
            }
        }
        if (_code.value == null) {
            register(force = true)
            return
        }
        if (commands.isNullOrEmpty()) return
        busyUntil = SystemClock.elapsedRealtime() + BUSY_WINDOW_MS
        val handled = handledResults()
        val results = ArrayList<CommandResult>()
        var changed = false
        for (element in commands) {
            val command = element as? JsonObject ?: continue
            val cmdId = command.string("id") ?: continue
            // Applied before, but the acknowledgement was lost: only report again.
            handled[cmdId]?.let { results += it; continue }
            val (event, result) = apply(cmdId, command)
            handled[cmdId] = result
            results += result
            changed = changed || result.ok
            saveHandled(handled)
            event?.let { _events.tryEmit(it) }
        }
        // The admin page shows the new accounts and settings as soon as it sees the result.
        if (changed) runCatching { register(force = true) }
        runCatching { acknowledge(results) }
    }

    private data class CommandResult(val cmd: String, val ok: Boolean, val error: String? = null, val note: String? = null)

    /** Runs one command; returns what to show on the TV (null = nothing) and the outcome for the admin page. */
    private suspend fun apply(cmdId: String, command: JsonObject): Pair<RemoteEvent?, CommandResult> {
        val type = command.string("type")
        fun ok(note: String? = null) = CommandResult(cmdId, true, note = note)
        fun failed(code: String) = CommandResult(cmdId, false, error = code)
        if (type == TYPE_SET_ACCOUNT || type == TYPE_CHANGE_SERVER) {
            val (event, error) = applySealed(type, command)
            return event to if (error == null) ok() else failed(error)
        }
        val data = command["data"] as? JsonObject ?: JsonObject(emptyMap())
        return try {
            when (type) {
                TYPE_SWITCH_ACCOUNT -> {
                    val p = findAccount(data) ?: return null to failed("no_account")
                    playlists.switchTo(p.id)
                    RemoteEvent.AccountSwitched(p.name) to ok()
                }
                TYPE_RENAME_ACCOUNT -> {
                    val p = findAccount(data) ?: return null to failed("no_account")
                    val name = data.string("name")?.trim().orEmpty().take(64)
                    if (name.isEmpty()) return null to failed("other")
                    playlists.rename(p.id, name)
                    null to ok()
                }
                TYPE_REMOVE_ACCOUNT -> {
                    val p = findAccount(data) ?: return null to failed("no_account")
                    // Removing the last one would leave the TV on the sign-in screen with nobody in front of it.
                    if (playlists.allPlaylists.first().size <= 1) return null to failed("last_account")
                    val wasActive = playlists.activePlaylistNow()?.id == p.id
                    playlists.deletePlaylist(p.id)
                    RemoteEvent.AccountRemoved(p.name, wasActive) to ok()
                }
                TYPE_SETTINGS -> {
                    val recreate = remoteSettings.apply(data)
                    RemoteEvent.SettingsChanged(recreate) to ok()
                }
                TYPE_REFRESH -> {
                    val p = playlists.activePlaylistNow() ?: return null to failed("no_account")
                    playlists.refreshChannels(p.id)
                    playlists.clearEpgError(p.id)
                    playlists.refreshEpgNow(p.id)
                    null to ok()
                }
                TYPE_CHECK_UPDATE -> when (updates.checkForRemote()) {
                    true -> null to ok("update_offered")
                    false -> null to ok("no_update")
                    null -> null to failed("update_unavailable")
                }
                TYPE_SEND_LOG -> {
                    uploadLog(REASON_REQUEST)
                    null to ok()
                }
                TYPE_MESSAGE -> {
                    val text = data.string("text")?.trim().orEmpty().take(MAX_MESSAGE_CHARS)
                    if (text.isEmpty()) return null to failed("other")
                    // A newer message replaces one that is still open.
                    prefs.edit().putString(KEY_MESSAGE, text).apply()
                    _message.value = text
                    null to ok("message_shown")
                }
                else -> null to failed("other")
            }
        } catch (e: BadSettingException) {
            null to failed("bad_setting")
        } catch (e: Exception) {
            Log.w(TAG, "Command $type failed: ${e.javaClass.simpleName}")
            // Failures of background work (refresh, log) stay on the admin page only.
            val show = type in listOf(TYPE_SWITCH_ACCOUNT, TYPE_REMOVE_ACCOUNT, TYPE_SETTINGS)
            (if (show) RemoteEvent.Failed(e) else null) to failed(errorCode(e))
        }
    }

    /** Accounts are named by server and user name exactly as the TV reported them. */
    private suspend fun findAccount(data: JsonObject) = playlists.allPlaylists.first()
        .firstOrNull { it.server == data.string("server") && it.username == data.string("username") }

    /** Decrypts and runs an account command; returns what to show and the error code for the admin page (null = success). */
    private suspend fun applySealed(type: String, command: JsonObject): Pair<RemoteEvent, String?> {
        val data = runCatching {
            val p = command["payload"]!!.jsonObject
            val sealed = SealedPayload(p.string("k")!!, p.string("iv")!!, p.string("c")!!)
            json.parseToJsonElement(keys.open(sealed).decodeToString()).jsonObject
        }.getOrElse {
            Log.w(TAG, "Cannot open command: ${it.javaClass.simpleName}")
            // A key that cannot decrypt is useless: make a new one so the next attempt works.
            keys.reset()
            prefs.edit().remove(KEY_REGISTERED_AT).apply()
            return RemoteEvent.Failed(null) to "decrypt"
        }
        // The encrypted part names the command too, so a payload cannot be replayed as another type.
        if (data.string("type") != type) return RemoteEvent.Failed(null) to "other"
        val sentAt = data["at"]?.jsonPrimitive?.longOrNull ?: 0L
        if (System.currentTimeMillis() - sentAt > COMMAND_MAX_AGE_MS) return RemoteEvent.Failed(null) to "expired_command"
        return try {
            when (type) {
                TYPE_SET_ACCOUNT -> {
                    val playlist = playlists.signIn(
                        server = data.string("server").orEmpty(),
                        username = data.string("username").orEmpty(),
                        password = data.string("password").orEmpty(),
                    )
                    val name = data.string("name")?.trim().orEmpty()
                    if (name.isNotEmpty()) playlists.rename(playlist.id, name)
                    RemoteEvent.AccountAdded(name.ifEmpty { playlist.name }) to null
                }
                else -> {
                    val active = playlists.activePlaylistNow() ?: return RemoteEvent.Failed(null) to "no_account"
                    playlists.changeServer(active.id, data.string("server").orEmpty())
                    RemoteEvent.ServerChanged to null
                }
            }
        } catch (e: Exception) {
            RemoteEvent.Failed(e) to errorCode(e)
        }
    }

    /** Outcomes of the last commands by id, so a command delivered twice is never applied twice. */
    private fun handledResults(): LinkedHashMap<String, CommandResult> {
        val map = LinkedHashMap<String, CommandResult>()
        runCatching {
            json.parseToJsonElement(prefs.getString(KEY_HANDLED, null) ?: return map).jsonObject.forEach { (id, v) ->
                val o = v.jsonObject
                map[id] = CommandResult(id, o["ok"]?.jsonPrimitive?.content == "true", o.string("error"), o.string("note"))
            }
        }
        return map
    }

    private fun saveHandled(map: LinkedHashMap<String, CommandResult>) {
        val kept = map.entries.toList().takeLast(MAX_HANDLED)
        val value = buildJsonObject {
            kept.forEach { (id, r) ->
                put(id, buildJsonObject {
                    put("ok", r.ok)
                    r.error?.let { put("error", it) }
                    r.note?.let { put("note", it) }
                })
            }
        }
        prefs.edit().putString(KEY_HANDLED, value.toString()).apply()
    }

    private suspend fun acknowledge(results: List<CommandResult>) {
        val id = prefs.getString(KEY_ID, null) ?: return
        val secret = prefs.getString(KEY_SECRET, null) ?: return
        val body = buildJsonObject {
            put("device", id)
            put("results", buildJsonArray {
                results.forEach { r ->
                    add(buildJsonObject {
                        put("cmd", r.cmd)
                        put("ok", r.ok)
                        r.error?.let { put("error", it) }
                        r.note?.let { put("note", it) }
                    })
                }
            })
        }
        post("/api/ack", body, bearer = secret) { status, _ -> if (status != 200) error("HTTP $status") }
    }

    /** After a crash the next start sends the log by itself, once per crash. */
    private suspend fun sendCrashLog() {
        if (!_enabled.value || _code.value == null) return
        val crash = ErrorLog.entries().firstOrNull { it.lineSequence().first().contains("  CRASH  ") } ?: return
        val marker = crash.lineSequence().first()
        if (marker == prefs.getString(KEY_CRASH_SENT, null)) return
        uploadLog(REASON_CRASH)
        prefs.edit().putString(KEY_CRASH_SENT, marker).apply()
    }

    /** The error log already has user names and passwords taken out of every address ([ErrorLog.sanitize]). */
    private suspend fun uploadLog(reason: String) {
        val id = prefs.getString(KEY_ID, null) ?: return
        val secret = prefs.getString(KEY_SECRET, null) ?: return
        val body = buildJsonObject {
            put("device", id)
            put("reason", reason)
            put("text", ErrorLog.export().take(MAX_LOG_CHARS))
        }
        post("/api/log", body, bearer = secret) { status, _ -> if (status != 200) error("HTTP $status") }
    }

    private suspend fun <T> post(path: String, body: JsonObject, bearer: String?, handle: (Int, String) -> T): T =
        withContext(Dispatchers.IO) {
            val request = Request.Builder().url(BuildConfig.REMOTE_URL.trimEnd('/') + path)
                .post(body.toString().toRequestBody(JSON_TYPE))
                .apply { if (bearer != null) header("Authorization", "Bearer $bearer") }
                .build()
            okHttp.newCall(request).execute().use { response -> handle(response.code, response.body?.string().orEmpty()) }
        }

    private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    private fun errorCode(e: Throwable): String = when (e) {
        is SourceException.InvalidCredentials -> "auth"
        is SourceException.AccountExpired -> "expired"
        is SourceException.AccountDisabled -> "disabled"
        is SourceException.NoNetwork -> "network"
        is SourceException.ServerUnreachable -> "unreachable"
        is SourceException.BadResponse -> "bad_response"
        is SourceException.EmptyList -> "empty"
        else -> "other"
    }

    private fun sha256(text: String): String =
        java.security.MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }

    private fun newSecret(): String {
        val bytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
        return Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    }

    private companion object {
        const val TAG = "RemoteSetup"
        const val TYPE_SET_ACCOUNT = "set_account"
        const val TYPE_CHANGE_SERVER = "change_server"
        const val TYPE_SWITCH_ACCOUNT = "switch_account"
        const val TYPE_RENAME_ACCOUNT = "rename_account"
        const val TYPE_REMOVE_ACCOUNT = "remove_account"
        const val TYPE_SETTINGS = "settings"
        const val TYPE_REFRESH = "refresh"
        const val TYPE_CHECK_UPDATE = "check_update"
        const val TYPE_SEND_LOG = "send_log"
        const val TYPE_MESSAGE = "message"
        const val MAX_MESSAGE_CHARS = 500
        const val KEY_MESSAGE = "message"
        const val REASON_CRASH = "crash"
        const val REASON_REQUEST = "request"
        const val BUSY_WINDOW_MS = 10 * 60_000L
        const val MAX_HANDLED = 30
        const val MAX_LOG_CHARS = 59_000
        const val FAST_POLL_MS = 30_000L
        const val WAITING_POLL_MS = 3 * 60_000L
        const val SLOW_POLL_MS = 15 * 60_000L
        const val FAST_WINDOW_MS = 20 * 60_000L
        const val REGISTER_INTERVAL_MS = 24 * 60 * 60_000L
        const val COMMAND_MAX_AGE_MS = 48 * 60 * 60_000L
        const val KEY_ID = "device_id"
        const val KEY_SECRET = "device_secret"
        const val KEY_CODE = "code"
        const val KEY_ENABLED = "enabled"
        const val KEY_REGISTERED_AT = "registered_at"
        const val KEY_REGISTERED_VERSION = "registered_version"
        const val KEY_REGISTERED_REMOTE = "registered_remote"
        const val KEY_HANDLED = "handled_commands"
        const val KEY_CRASH_SENT = "crash_sent"
        const val KEY_ACCOUNTS_HASH = "accounts_hash"
        const val MAX_ACCOUNTS = 10
        val JSON_TYPE = "application/json".toMediaType()
    }
}

/** "K7M42P" → "K7M-42P", easier to read aloud. */
fun formatDeviceCode(code: String): String = if (code.length == 6) code.take(3) + "-" + code.drop(3) else code
