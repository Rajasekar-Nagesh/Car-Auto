package app.carauto.link

import android.app.Notification
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.Icon
import android.content.Context
import android.service.notification.StatusBarNotification
import android.util.Base64
import org.json.JSONObject
import java.io.ByteArrayOutputStream

/**
 * Google Maps (or Waze) navigating on the phone: its turn-by-turn notification
 * ("200 m · Turn right onto MG Road", ETA, turn arrow) is mirrored to the car.
 */
object PhoneNav {
    private val NAV_APPS = mapOf(
        "com.google.android.apps.maps" to "Google Maps",
        "com.google.android.apps.mapslite" to "Google Maps Go",
        "com.waze" to "Waze",
    )

    @Volatile var current: JSONObject? = null
        private set
    private var currentKey: String? = null
    private var lastSig = ""
    private var lastIconKey = ""
    private var lastIcon: String? = null

    private fun isNav(sbn: StatusBarNotification): Boolean {
        if (sbn.packageName !in NAV_APPS) return false
        val n = sbn.notification ?: return false
        val ongoing = n.flags and Notification.FLAG_ONGOING_EVENT != 0
        val ch = runCatching { n.channelId.orEmpty() }.getOrDefault("").lowercase()
        return ongoing && (n.category == Notification.CATEGORY_NAVIGATION || ch.contains("nav") || n.category == null)
    }

    fun onPosted(ctx: Context, sbn: StatusBarNotification) {
        if (!isNav(sbn)) return
        val x = sbn.notification.extras ?: return
        val title = x.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty()
        val text = (x.getCharSequence(Notification.EXTRA_BIG_TEXT) ?: x.getCharSequence(Notification.EXTRA_TEXT))?.toString().orEmpty()
        val sub = (x.getCharSequence(Notification.EXTRA_SUB_TEXT) ?: x.getCharSequence(Notification.EXTRA_INFO_TEXT))?.toString().orEmpty()
        if (title.isBlank() && text.isBlank()) return
        val sig = "$title|$text|$sub"
        if (sig == lastSig && currentKey == sbn.key) return
        lastSig = sig
        currentKey = sbn.key
        val o = JSONObject()
            .put("type", "phoneNav").put("active", true)
            .put("app", NAV_APPS[sbn.packageName])
            .put("title", title).put("text", text).put("sub", sub)
        // Turn arrow: the notification's large icon (only re-sent when it changes)
        val icon = runCatching { iconData(ctx, sbn.notification) }.getOrNull()
        val iconKey = icon?.length?.toString() + (icon?.takeLast(40) ?: "")
        if (iconKey != lastIconKey) {
            lastIconKey = iconKey
            lastIcon = icon
        }
        o.put("icon", lastIcon ?: JSONObject.NULL)
        current = o
        PhoneHub.listener?.invoke(o)
    }

    fun onRemoved(sbn: StatusBarNotification) {
        if (sbn.key != currentKey) return
        currentKey = null
        current = null
        lastSig = ""
        PhoneHub.listener?.invoke(JSONObject().put("type", "phoneNav").put("active", false))
    }

    private fun iconData(ctx: Context, n: Notification): String? {
        val icon: Icon = n.getLargeIcon() ?: return null
        val d = icon.loadDrawable(ctx) ?: return null
        val size = 96
        val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        d.setBounds(0, 0, size, size)
        d.draw(Canvas(bmp))
        val out = ByteArrayOutputStream()
        bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
        return "data:image/png;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    }
}
