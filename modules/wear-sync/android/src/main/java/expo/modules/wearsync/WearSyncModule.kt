package expo.modules.wearsync

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioManager
import android.net.Uri
import com.google.android.gms.wearable.PutDataMapRequest
import com.google.android.gms.wearable.Wearable
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import java.io.ByteArrayOutputStream
import java.net.URL
import java.util.zip.GZIPOutputStream
import kotlin.math.roundToInt

/**
 * What the watch needs to look like the phone. Only the dark appearance:
 * the watch is always on true black, so the background tint, the light
 * accent and the theme mode have nothing to say there.
 */
class ThemeRecord : Record {
  /** `#RRGGBB`: the accent the dark appearance paints, wallpaper's included. */
  @Field val accent: String = "#1DB954"
  /** `round` | `pointier`. */
  @Field val borderStyle: String = "round"
  /** Settings › Appearance › Text size, as a factor (0.9 … 1.3). */
  @Field val textScale: Double = 1.0
  /** The app's language, as a tag such as `pt-BR`. */
  @Field val language: String? = null
}

/**
 * The active server, as the watch authenticates with it. Never the password
 * itself unless the profile only works with it (cleartext auth, Ampache).
 */
class ServerRecord : Record {
  @Field val serverUrl: String = ""
  @Field val urls: List<String> = emptyList()
  @Field val username: String = ""
  @Field val token: String = ""
  @Field val salt: String = ""
  @Field val apiKey: String? = null
  @Field val password: String? = null
  @Field val name: String? = null
  @Field val serverType: String? = null
  /** Jellyfin only, where token and salt are empty. */
  @Field val jfToken: String? = null
  @Field val jfUserId: String? = null
  @Field val jfDeviceId: String? = null
}

/**
 * Writes to the Wearable Data Layer. A DataItem, not a message: it is kept
 * by the system and delivered when the watch next connects, so a change made
 * with the watch off is still there when it wakes. The paths and keys are the
 * contract with the watch app (`SyncProtocol.kt` there): change both together.
 *
 * The watch only sees these if its app has the same applicationId as this one
 * and is signed with the same key.
 */
class WearSyncModule : Module() {
  private val context: Context
    get() = requireNotNull(appContext.reactContext)

  private val audio: AudioManager
    get() = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager

  override fun definition() = ModuleDefinition {
    Name("WearSync")

    Events("command")

    OnCreate {
      instance = this@WearSyncModule
    }

    OnDestroy {
      if (instance === this@WearSyncModule) instance = null
    }

    Function("pushTheme") { theme: ThemeRecord ->
      val request = PutDataMapRequest.create(PATH_THEME).apply {
        dataMap.putString("accent", theme.accent)
        dataMap.putString("borderStyle", theme.borderStyle)
        dataMap.putFloat("textScale", theme.textScale.toFloat())
        theme.language?.let { dataMap.putString("language", it) }
        // Same values twice are not a change to the Data Layer: the stamp
        // makes every push one, so a watch that missed it hears it again.
        dataMap.putLong("at", System.currentTimeMillis())
      }.asPutDataRequest().setUrgent()
      Wearable.getDataClient(context).putDataItem(request)
      Unit
    }

    Function("pushServer") { server: ServerRecord ->
      val request = PutDataMapRequest.create(PATH_SERVER).apply {
        dataMap.putString("serverUrl", server.serverUrl)
        dataMap.putStringArrayList("urls", ArrayList(server.urls))
        dataMap.putString("username", server.username)
        dataMap.putString("token", server.token)
        dataMap.putString("salt", server.salt)
        server.apiKey?.let { dataMap.putString("apiKey", it) }
        server.password?.let { dataMap.putString("password", it) }
        server.name?.let { dataMap.putString("name", it) }
        server.serverType?.let { dataMap.putString("serverType", it) }
        server.jfToken?.let { dataMap.putString("jfToken", it) }
        server.jfUserId?.let { dataMap.putString("jfUserId", it) }
        server.jfDeviceId?.let { dataMap.putString("jfDeviceId", it) }
        dataMap.putLong("at", System.currentTimeMillis())
      }.asPutDataRequest().setUrgent()
      Wearable.getDataClient(context).putDataItem(request)
      Unit
    }

    /** Signed out, or a local profile: the watch forgets the server. */
    Function("clearServer") {
      val uri = Uri.Builder().scheme("wear").path(PATH_SERVER).build()
      Wearable.getDataClient(context).deleteDataItems(uri)
      Unit
    }

    /**
     * What is playing, for the watch that asked (`nodeId` from its command). A
     * message and not a DataItem: it only means something right now, and a
     * watch that is not looking should not be woken for it.
     */
    Function("sendNow") { nodeId: String, json: String ->
      Wearable.getMessageClient(context).sendMessage(nodeId, PATH_NOW, json.toByteArray())
      Unit
    }

    /**
     * The cover itself, small enough for a message: the key it goes under, a
     * line feed, and a JPEG. In the background, so it can read and download.
     */
    AsyncFunction("sendCover") { nodeId: String, key: String, uri: String ->
      val payload = "$key\n".toByteArray() + coverJpeg(uri, COVER_PX)
      Wearable.getMessageClient(context).sendMessage(nodeId, PATH_COVER, payload)
      Unit
    }

    /** What the watch asked of the library, as JSON. */
    AsyncFunction("sendAnswer") { nodeId: String, ask: Int, json: String ->
      sendParts(nodeId, ask, json.toByteArray())
    }

    /**
     * A cover the watch asked for. With none to give, or one that cannot be
     * read, the answer has no parts, so the watch does not wait for it.
     */
    AsyncFunction("sendCoverAnswer") { nodeId: String, ask: Int, uri: String?, px: Int ->
      val jpeg = uri?.let { runCatching { coverJpeg(it, px) }.getOrNull() }
      sendParts(nodeId, ask, jpeg)
    }

    /** The phone's media volume, 0 to 1: what the watch's crown turns. */
    Function("getVolume") {
      audio.getStreamVolume(AudioManager.STREAM_MUSIC).toDouble() /
        audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
    }

    Function("setVolume") { level: Double ->
      val max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
      val index = (level * max).roundToInt().coerceIn(0, max)
      try {
        audio.setStreamVolume(AudioManager.STREAM_MUSIC, index, 0)
      } catch (_: SecurityException) {
        // Do not disturb can forbid it: the watch is told the volume it stays at.
      }
      Unit
    }
  }

  /**
   * An answer can be longer than a message: it goes gzipped, in as many parts
   * as it takes, each headed by a line `ask:part:parts`.
   */
  private fun sendParts(nodeId: String, ask: Int, answer: ByteArray?) {
    val messages = Wearable.getMessageClient(context)
    if (answer == null) {
      messages.sendMessage(nodeId, PATH_ANSWER, "$ask:0:0\n".toByteArray())
      return
    }
    val zipped = ByteArrayOutputStream().also { out ->
      GZIPOutputStream(out).use { it.write(answer) }
    }.toByteArray()
    val parts = (zipped.size + PART_BYTES - 1) / PART_BYTES
    for (part in 0 until parts) {
      val from = part * PART_BYTES
      val chunk = zipped.copyOfRange(from, minOf(from + PART_BYTES, zipped.size))
      messages.sendMessage(nodeId, PATH_ANSWER, "$ask:$part:$parts\n".toByteArray() + chunk)
    }
  }

  /** The picture at `uri`, `px` across at most. */
  private fun coverJpeg(uri: String, px: Int): ByteArray {
    val bytes = if (uri.startsWith("http")) {
      URL(uri).openConnection().run {
        connectTimeout = COVER_TIMEOUT_MS
        readTimeout = COVER_TIMEOUT_MS
        getInputStream().use { it.readBytes() }
      }
    } else {
      requireNotNull(context.contentResolver.openInputStream(Uri.parse(uri))).use { it.readBytes() }
    }
    val size = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, size)
    // Big originals are read at a fraction: whole, they can take all the memory.
    val options = BitmapFactory.Options().apply {
      inSampleSize = maxOf(1, minOf(size.outWidth, size.outHeight) / px.coerceAtLeast(1))
    }
    val full = requireNotNull(BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options))
    val scale = minOf(1f, px.toFloat() / minOf(full.width, full.height))
    val small = Bitmap.createScaledBitmap(
      full,
      (full.width * scale).roundToInt().coerceAtLeast(1),
      (full.height * scale).roundToInt().coerceAtLeast(1),
      true,
    )
    var quality = 85
    while (true) {
      val jpeg = ByteArrayOutputStream().also { small.compress(Bitmap.CompressFormat.JPEG, quality, it) }
      if (jpeg.size() <= COVER_MAX_BYTES || quality <= 25) return jpeg.toByteArray()
      quality -= 20
    }
  }

  fun emitCommand(nodeId: String, json: String) {
    sendEvent("command", mapOf("nodeId" to nodeId, "json" to json))
  }

  companion object {
    const val PATH_THEME = "/resonus/theme"
    const val PATH_SERVER = "/resonus/server"
    /** Watch to phone: a press on the remote control, or "still looking". */
    const val PATH_COMMAND = "/resonus/command"
    /** Phone to watch: what is playing. */
    const val PATH_NOW = "/resonus/now"
    /** Phone to watch: the cover of what is playing. */
    const val PATH_COVER = "/resonus/cover"

    /** Phone to watch: the answer to an `ask` command, in parts. */
    const val PATH_ANSWER = "/resonus/answer"
    private const val PART_BYTES = 80_000

    /** A watch's screen, across. */
    private const val COVER_PX = 400
    /** A message takes 100 KB, key included. */
    private const val COVER_MAX_BYTES = 90_000
    private const val COVER_TIMEOUT_MS = 10_000

    /** Set while JS is loaded, which is when a command can be carried out. */
    @Volatile var instance: WearSyncModule? = null
      private set
  }
}
