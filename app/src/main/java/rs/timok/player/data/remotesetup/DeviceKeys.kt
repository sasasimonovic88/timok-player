package rs.timok.player.data.remotesetup

import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.spec.MGF1ParameterSpec
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.OAEPParameterSpec
import javax.crypto.spec.PSource
import javax.crypto.spec.SecretKeySpec

/** Encrypted command data: AES-GCM ciphertext [c] with [iv], and its AES key [k] wrapped with this device's RSA key. */
internal data class SealedPayload(val k: String, val iv: String, val c: String)

/**
 * The device's RSA key pair for remote setup. The admin page encrypts account data with the public key in the
 * browser, so only this device can read it. The private key stays in the Android Keystore; boxes whose
 * Keystore is broken (it happens on cheap firmware) get a software key in the app's private storage instead.
 *
 * RSA-OAEP with SHA-1 (also for MGF1): the one OAEP variant every Keystore version and WebCrypto agree on.
 */
internal class DeviceKeys(private val prefs: SharedPreferences) {

    @Volatile private var cached: KeyPair? = null

    /** X.509 SubjectPublicKeyInfo, Base64; what WebCrypto imports as "spki". */
    fun publicKeyBase64(): String = Base64.encodeToString(keyPair().public.encoded, Base64.NO_WRAP)

    fun open(payload: SealedPayload): ByteArray {
        val rsa = Cipher.getInstance("RSA/ECB/OAEPWithSHA-1AndMGF1Padding")
        rsa.init(Cipher.DECRYPT_MODE, keyPair().private, OAEP_SHA1)
        val aesKey = rsa.doFinal(Base64.decode(payload.k, Base64.DEFAULT))
        val aes = Cipher.getInstance("AES/GCM/NoPadding")
        aes.init(Cipher.DECRYPT_MODE, SecretKeySpec(aesKey, "AES"), GCMParameterSpec(128, Base64.decode(payload.iv, Base64.DEFAULT)))
        return aes.doFinal(Base64.decode(payload.c, Base64.DEFAULT))
    }

    /** Throws the key away; the next [publicKeyBase64] makes a new one (it must then be registered again). */
    fun reset() {
        cached = null
        runCatching { keyStore().deleteEntry(ALIAS) }
        prefs.edit().remove(KEY_SOFT_PRIVATE).remove(KEY_SOFT_PUBLIC).apply()
    }

    @Synchronized
    private fun keyPair(): KeyPair {
        cached?.let { return it }
        val pair = softKey() ?: keystoreKey() ?: createKeystoreKey() ?: createSoftKey()
        cached = pair
        return pair
    }

    private fun keyStore(): KeyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }

    private fun keystoreKey(): KeyPair? = runCatching {
        val entry = keyStore().getEntry(ALIAS, null) as? KeyStore.PrivateKeyEntry ?: return null
        KeyPair(entry.certificate.publicKey, entry.privateKey)
    }.getOrNull()

    private fun createKeystoreKey(): KeyPair? = runCatching {
        val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, ANDROID_KEYSTORE)
        generator.initialize(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_DECRYPT or KeyProperties.PURPOSE_ENCRYPT)
                .setKeySize(2048)
                .setDigests(KeyProperties.DIGEST_SHA1, KeyProperties.DIGEST_SHA256)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_RSA_OAEP)
                .build()
        )
        val pair = generator.generateKeyPair()
        // Some firmware creates keys it then cannot use: prove the round trip before relying on it.
        selfTest(pair)
        pair
    }.onFailure {
        Log.w(TAG, "Keystore key unavailable, using a software key: $it")
        runCatching { keyStore().deleteEntry(ALIAS) }
    }.getOrNull()

    private fun softKey(): KeyPair? {
        val private = prefs.getString(KEY_SOFT_PRIVATE, null) ?: return null
        val public = prefs.getString(KEY_SOFT_PUBLIC, null) ?: return null
        return runCatching {
            val factory = KeyFactory.getInstance("RSA")
            KeyPair(
                factory.generatePublic(X509EncodedKeySpec(Base64.decode(public, Base64.DEFAULT))),
                factory.generatePrivate(PKCS8EncodedKeySpec(Base64.decode(private, Base64.DEFAULT))),
            )
        }.getOrNull()
    }

    private fun createSoftKey(): KeyPair {
        val pair = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair()
        prefs.edit()
            .putString(KEY_SOFT_PRIVATE, Base64.encodeToString(pair.private.encoded, Base64.NO_WRAP))
            .putString(KEY_SOFT_PUBLIC, Base64.encodeToString(pair.public.encoded, Base64.NO_WRAP))
            .apply()
        return pair
    }

    private fun selfTest(pair: KeyPair) {
        val probe = byteArrayOf(1, 2, 3, 4)
        // Encrypt with a plain copy of the public key, as the browser does.
        val public = KeyFactory.getInstance("RSA").generatePublic(X509EncodedKeySpec(pair.public.encoded))
        val enc = Cipher.getInstance("RSA/ECB/OAEPWithSHA-1AndMGF1Padding").apply { init(Cipher.ENCRYPT_MODE, public, OAEP_SHA1) }
        val dec = Cipher.getInstance("RSA/ECB/OAEPWithSHA-1AndMGF1Padding").apply { init(Cipher.DECRYPT_MODE, pair.private, OAEP_SHA1) }
        check(dec.doFinal(enc.doFinal(probe)).contentEquals(probe)) { "key self-test failed" }
    }

    private companion object {
        const val TAG = "DeviceKeys"
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
        const val ALIAS = "timok_remote_setup"
        const val KEY_SOFT_PRIVATE = "soft_private"
        const val KEY_SOFT_PUBLIC = "soft_public"
        val OAEP_SHA1 = OAEPParameterSpec("SHA-1", "MGF1", MGF1ParameterSpec.SHA1, PSource.PSpecified.DEFAULT)
    }
}
