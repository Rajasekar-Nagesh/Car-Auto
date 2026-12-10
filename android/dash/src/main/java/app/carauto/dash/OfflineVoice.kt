package app.carauto.dash

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import org.vosk.Model
import org.vosk.Recognizer
import org.vosk.android.RecognitionListener
import org.vosk.android.SpeechService
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.ZipInputStream
import kotlin.concurrent.thread

/**
 * Offline voice recognition (Vosk) for stereos without a working Google
 * speech service. Uses the stereo's microphone directly and needs no
 * internet once the language model (~36 MB, English – India) is downloaded.
 */
object OfflineVoice {

    private const val MODEL_URL = "https://alphacephei.com/vosk/models/vosk-model-small-en-in-0.4.zip"
    private const val MARKER = ".carauto-ready"

    private val main = Handler(Looper.getMainLooper())
    @Volatile private var model: Model? = null
    private var service: SpeechService? = null
    @Volatile private var downloading = false

    private fun dir(ctx: Context) = File(ctx.filesDir, "voice-model")

    fun ready(ctx: Context) = File(dir(ctx), MARKER).exists()

    fun isDownloading() = downloading

    /** Download and unpack the model; progress 0..100 via [onEvent] {type:"voiceModel", ...}. */
    fun download(ctx: Context, onEvent: (JSONObject) -> Unit) {
        if (downloading) return
        downloading = true
        val app = ctx.applicationContext
        thread(name = "carauto-voice-model", isDaemon = true) {
            val target = dir(app)
            try {
                target.deleteRecursively()
                target.mkdirs()
                val conn = URL(MODEL_URL).openConnection() as HttpURLConnection
                conn.connectTimeout = 15000
                conn.readTimeout = 30000
                conn.setRequestProperty("User-Agent", "Car-Auto/1.0 (Android car stereo)")
                if (conn.responseCode != 200) throw IllegalStateException("HTTP ${conn.responseCode}")
                val total = conn.contentLengthLong.takeIf { it > 0 } ?: (36L * 1024 * 1024)
                var read = 0L
                var lastPct = -1
                val counting = object : java.io.FilterInputStream(conn.inputStream) {
                    override fun read(b: ByteArray, off: Int, len: Int): Int {
                        val n = super.read(b, off, len)
                        if (n > 0) {
                            read += n
                            val pct = (read * 100 / total).toInt().coerceIn(0, 99)
                            if (pct != lastPct) {
                                lastPct = pct
                                onEvent(JSONObject().put("type", "voiceModel").put("progress", pct))
                            }
                        }
                        return n
                    }
                }
                ZipInputStream(counting.buffered()).use { zip ->
                    while (true) {
                        val entry = zip.nextEntry ?: break
                        // drop the archive's top folder (vosk-model-small-en-in-0.4/...)
                        val rel = entry.name.substringAfter('/', "")
                        if (rel.isEmpty() || rel.contains("..")) continue
                        val out = File(target, rel)
                        if (entry.isDirectory) out.mkdirs()
                        else {
                            out.parentFile?.mkdirs()
                            out.outputStream().use { zip.copyTo(it) }
                        }
                    }
                }
                File(target, MARKER).writeText("ok")
                model?.close()
                model = null
                onEvent(JSONObject().put("type", "voiceModel").put("progress", 100).put("done", true))
            } catch (e: Exception) {
                target.deleteRecursively()
                onEvent(JSONObject().put("type", "voiceModel").put("error", e.message ?: "download failed"))
            } finally {
                downloading = false
            }
        }
    }

    /** Start listening; emits voice events ("ready", "partial", "final", "error") like the Google path. */
    fun start(ctx: Context, emitVoice: (String, String) -> Unit) {
        val app = ctx.applicationContext
        stop()
        thread(name = "carauto-voice", isDaemon = true) {
            try {
                val m = model ?: Model(dir(app).absolutePath).also { model = it }
                val rec = Recognizer(m, 16000f)
                main.post {
                    try {
                        val s = SpeechService(rec, 16000f)
                        service = s
                        var lastPartial = ""
                        s.startListening(object : RecognitionListener {
                            override fun onPartialResult(hypothesis: String?) {
                                val p = runCatching { JSONObject(hypothesis ?: "{}").optString("partial") }.getOrDefault("")
                                if (p.isNotBlank() && p != lastPartial) {
                                    lastPartial = p
                                    emitVoice("partial", p)
                                }
                            }

                            override fun onResult(hypothesis: String?) {
                                val t = runCatching { JSONObject(hypothesis ?: "{}").optString("text") }.getOrDefault("")
                                if (t.isNotBlank()) {
                                    stop()
                                    emitVoice("final", t)
                                }
                            }

                            override fun onFinalResult(hypothesis: String?) = onResult(hypothesis)

                            override fun onError(exception: Exception?) {
                                stop()
                                emitVoice("error", "error-3")
                            }

                            override fun onTimeout() {
                                stop()
                                if (lastPartial.isNotBlank()) emitVoice("final", lastPartial) else emitVoice("error", "no-match")
                            }
                        }, 9000)
                        emitVoice("ready", "offline")
                    } catch (e: Exception) {
                        emitVoice("error", "error-3") // microphone unavailable
                    }
                }
            } catch (e: Exception) {
                emitVoice("error", "offline-model")
            }
        }
    }

    fun stop() {
        val s = service ?: return
        service = null
        runCatching { s.stop() }
        runCatching { s.shutdown() }
    }
}
