package rs.timok.player.data.remotesetup

import android.app.ActivityManager
import android.content.Context
import android.hardware.display.DisplayManager
import android.os.Build
import android.view.Display
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import okhttp3.OkHttpClient
import rs.timok.player.data.log.ErrorLog
import rs.timok.player.data.net.SecureDns
import rs.timok.player.data.repo.PlaylistRepository
import rs.timok.player.data.settings.AppPrefs
import rs.timok.player.data.settings.SettingsStore
import rs.timok.player.epg.EpgPresets
import rs.timok.player.player.BufferMode
import rs.timok.player.player.DecoderMode
import rs.timok.player.player.PlaybackController
import rs.timok.player.system.AutoStart
import rs.timok.player.system.LocaleHelper
import java.util.Locale
import javax.inject.Inject
import javax.inject.Singleton
import kotlin.math.abs
import kotlin.math.roundToInt

/** A setting support sent that this app does not accept; nothing of that command is applied. */
class BadSettingException(key: String) : Exception("bad setting: $key")

/**
 * The settings support can see and change on the admin page (same list as SETTINGS in cloudflare/admin/worker.js),
 * plus a short device description. Only what helps with playback and guide problems; never the parental PIN, the
 * backup or anything outside this app.
 */
@Singleton
class RemoteSettings @Inject constructor(
    @ApplicationContext private val context: Context,
    private val settings: SettingsStore,
    private val playlists: PlaylistRepository,
    private val playback: PlaybackController,
    private val dns: SecureDns,
    private val okHttp: OkHttpClient,
) {
    /** Current values, as the admin page shows them. */
    suspend fun snapshot(): JsonObject {
        val active = playlists.activePlaylistNow()
        val epgUrl = active?.epgUrl.orEmpty()
        // A guide link can carry the provider's user name and password; those never leave the TV.
        val safeUrl = ErrorLog.sanitize(epgUrl)
        return buildJsonObject {
            put("secureDns", AppPrefs.secureDns.value)
            put("textureVideo", settings.textureVideo.first())
            put("limitVideo", settings.limitVideoToDisplay.first())
            put("standbyAwake", AppPrefs.standbyAwake.value)
            put("autoStart", AppPrefs.autoStart(context))
            put("autoStartNeedsGrant", AutoStart.needsOverlayGrant(context))
            put("decoder", AppPrefs.decoderMode.value.name)
            put("buffer", AppPrefs.bufferMode.value.name)
            put("screenMargin", AppPrefs.screenMargin.value)
            // 0.9f is 0.8999999761… as a double; the admin page compares with 0.9.
            put("uiScale", (AppPrefs.uiScale.value * 10).roundToInt() / 10.0)
            put("language", AppPrefs.language(context))
            if (active != null) {
                put("epgUrl", safeUrl)
                if (safeUrl != epgUrl) put("epgUrlMasked", true)
            }
            putJsonArray("epgPresets") { AppPrefs.epgPresets.value.sorted().forEach { add(JsonPrimitive(it)) } }
        }
    }

    /** Built-in guides as "id|label" for the admin page's check boxes, labels in Serbian (Latin). */
    fun epgOptions(): JsonArray {
        val labels = EpgPresets.labels(Locale("sr"))
        return buildJsonArray { EpgPresets.all.forEach { add(JsonPrimitive("${it.id}|${labels[it.id] ?: it.id}")) } }
    }

    /** What helps support judge a problem: Android version, chip, screen and memory. */
    fun deviceInfo(): JsonObject = buildJsonObject {
        put("android", Build.VERSION.RELEASE)
        put("sdk", Build.VERSION.SDK_INT)
        val chip = if (Build.VERSION.SDK_INT >= 31 && Build.SOC_MODEL != Build.UNKNOWN) "${Build.HARDWARE} (${Build.SOC_MODEL})" else Build.HARDWARE
        put("hardware", chip)
        runCatching {
            val mode = context.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY).mode
            put("display", "${mode.physicalWidth}×${mode.physicalHeight} ${mode.refreshRate.roundToInt()} Hz")
        }
        put("heapMb", (Runtime.getRuntime().maxMemory() / (1024 * 1024)).toInt())
        context.getSystemService(ActivityManager::class.java)?.let { put("lowRam", it.isLowRamDevice) }
        put("logCount", ErrorLog.count.value)
    }

    /**
     * Checks every value first and only then applies them, so a bad value changes nothing.
     * Returns true when the activity must be rebuilt (language).
     */
    suspend fun apply(data: JsonObject): Boolean {
        val changes = data.mapValues { (key, value) -> parse(key, value) }
        var restartPlayer = false
        var reloadGuide = false
        var recreate = false
        for ((key, value) in changes) {
            when (key) {
                "secureDns" -> {
                    AppPrefs.setSecureDns(context, value as Boolean)
                    // New lookups and connections only, like the switch in Settings.
                    dns.clear()
                    // Closing a TLS socket writes to the network: not on the caller's (possibly main) thread.
                    withContext(Dispatchers.IO) { okHttp.connectionPool.evictAll() }
                }
                "textureVideo" -> settings.setTextureVideo(value as Boolean)
                "limitVideo" -> settings.setLimitVideoToDisplay(value as Boolean)
                "standbyAwake" -> withContext(Dispatchers.Main) { AppPrefs.setStandbyAwake(context, value as Boolean) }
                "autoStart" -> AppPrefs.setAutoStart(context, value as Boolean)
                "decoder" -> {
                    AppPrefs.setDecoderMode(context, value as DecoderMode)
                    restartPlayer = true
                }
                "buffer" -> {
                    AppPrefs.setBufferMode(context, value as BufferMode)
                    restartPlayer = true
                }
                "screenMargin" -> AppPrefs.setScreenMargin(context, value as Int)
                "uiScale" -> AppPrefs.setUiScale(context, value as Float)
                "language" -> if (value != AppPrefs.language(context)) {
                    AppPrefs.setLanguage(context, value as String)
                    LocaleHelper.apply(context)
                    recreate = true
                }
                "epgUrl" -> {
                    val active = playlists.activePlaylistNow() ?: throw BadSettingException(key)
                    playlists.setEpgUrl(active.id, (value as String).ifEmpty { null })
                    reloadGuide = true
                }
                "epgPresets" -> {
                    @Suppress("UNCHECKED_CAST")
                    AppPrefs.setEpgPresets(context, value as Set<String>)
                    reloadGuide = true
                }
            }
        }
        if (restartPlayer) withContext(Dispatchers.Main) { playback.restartLive() }
        if (reloadGuide) playlists.activePlaylistNow()?.let {
            playlists.clearEpgError(it.id)
            playlists.refreshEpgNow(it.id)
        }
        return recreate
    }

    private fun parse(key: String, value: kotlinx.serialization.json.JsonElement): Any {
        val p = value as? JsonPrimitive
        fun bool() = p?.takeIf { !it.isString }?.booleanOrNull ?: throw BadSettingException(key)
        fun text() = p?.takeIf { it.isString }?.content ?: throw BadSettingException(key)
        return when (key) {
            "secureDns", "textureVideo", "limitVideo", "standbyAwake", "autoStart" -> bool()
            "decoder" -> runCatching { DecoderMode.valueOf(text()) }.getOrElse { throw BadSettingException(key) }
            "buffer" -> runCatching { BufferMode.valueOf(text()) }.getOrElse { throw BadSettingException(key) }
            "screenMargin" -> p?.intOrNull?.takeIf { it in AppPrefs.screenMargins } ?: throw BadSettingException(key)
            "uiScale" -> {
                val d = p?.doubleOrNull ?: throw BadSettingException(key)
                AppPrefs.uiScales.firstOrNull { abs(it - d) < 0.01 } ?: throw BadSettingException(key)
            }
            "language" -> text().takeIf { it in AppPrefs.languages } ?: throw BadSettingException(key)
            "epgUrl" -> text().trim().takeIf {
                // A masked link (***) sent back would replace the real one with a broken one.
                it.isEmpty() || (Regex("^https?://\\S+$").matches(it) && "***" !in it && it.length <= 500)
            } ?: throw BadSettingException(key)
            "epgPresets" -> {
                val known = EpgPresets.all.map { it.id }.toSet()
                val ids = runCatching { value.jsonArray.map { (it as JsonPrimitive).content } }.getOrNull()
                    ?: throw BadSettingException(key)
                if (!known.containsAll(ids)) throw BadSettingException(key)
                ids.toSet()
            }
            else -> throw BadSettingException(key)
        }
    }
}
