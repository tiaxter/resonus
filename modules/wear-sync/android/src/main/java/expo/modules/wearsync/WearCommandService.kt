package expo.modules.wearsync

import com.google.android.gms.wearable.MessageEvent
import com.google.android.gms.wearable.Wearable
import com.google.android.gms.wearable.WearableListenerService

/**
 * The watch used as a remote control. Each message goes to JS, where the queue
 * lives. With the app closed there is no JS to press into: the watch is told
 * so, and asks for Resonus to be opened instead of showing dead buttons.
 */
class WearCommandService : WearableListenerService() {
  override fun onMessageReceived(event: MessageEvent) {
    if (event.path != WearSyncModule.PATH_COMMAND) return
    val module = WearSyncModule.instance
    if (module == null) {
      Wearable.getMessageClient(this)
        .sendMessage(event.sourceNodeId, WearSyncModule.PATH_NOW, CLOSED.toByteArray())
      return
    }
    module.emitCommand(event.sourceNodeId, String(event.data))
  }

  private companion object {
    const val CLOSED = """{"closed":true}"""
  }
}
