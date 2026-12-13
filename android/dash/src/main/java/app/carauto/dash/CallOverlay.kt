package app.carauto.dash

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject

/**
 * Car-Auto's call card floating above every app — including the stereo's own
 * Bluetooth phone screen, which another app can't remove. Shown while a call
 * rings or is active and Car-Auto isn't on screen (inside Car-Auto its own
 * call screen is used). Needs "Display over other apps".
 */
object CallOverlay {
    private val main = Handler(Looper.getMainLooper())
    private var view: View? = null
    private var call: JSONObject? = null
    private var tick: Runnable? = null
    var onAction: ((String) -> Unit)? = null
    @Volatile var appForeground = true

    fun allowed(ctx: Context) = Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(ctx)

    /** {state: ringing|active|dialing|idle, name, number, since} */
    fun update(ctx: Context, c: JSONObject) {
        main.post {
            val state = c.optString("state", "idle")
            call = if (state == "idle") null else c
            refresh(ctx.applicationContext)
        }
    }

    fun setForeground(ctx: Context, fg: Boolean) {
        appForeground = fg
        main.post { refresh(ctx.applicationContext) }
    }

    private fun refresh(ctx: Context) {
        val c = call
        if (c == null || appForeground || !allowed(ctx)) { hide(ctx); return }
        show(ctx, c)
    }

    private fun dp(ctx: Context, v: Int) = (v * ctx.resources.displayMetrics.density).toInt()

    private fun pill(ctx: Context, color: Int) = GradientDrawable().apply { cornerRadius = dp(ctx, 40).toFloat(); setColor(color) }

    @SuppressLint("SetTextI18n")
    private fun show(ctx: Context, c: JSONObject) {
        val wm = ctx.getSystemService(Context.WINDOW_SERVICE) as WindowManager
        hide(ctx)
        val state = c.optString("state")
        val name = c.optString("name").ifBlank { c.optString("number").ifBlank { "Unknown caller" } }
        val root = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(ctx, 24), dp(ctx, 16), dp(ctx, 16), dp(ctx, 16))
            background = GradientDrawable().apply { cornerRadius = dp(ctx, 32).toFloat(); setColor(Color.rgb(0x1c, 0x1d, 0x21)) }
            elevation = dp(ctx, 12).toFloat()
        }
        val texts = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        val title = TextView(ctx).apply {
            text = name; textSize = 26f; setTextColor(Color.WHITE); setTypeface(typeface, Typeface.BOLD); maxLines = 1
        }
        val sub = TextView(ctx).apply { textSize = 16f; setTextColor(Color.rgb(0x9a, 0xa0, 0xa6)) }
        texts.addView(title)
        texts.addView(sub)
        texts.setOnClickListener { onAction?.invoke("open") }
        root.addView(texts, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        fun btn(label: String, color: Int, action: String) = Button(ctx).apply {
            text = label; textSize = 18f; isAllCaps = false; setTextColor(Color.WHITE)
            background = pill(ctx, color)
            setPadding(dp(ctx, 28), dp(ctx, 14), dp(ctx, 28), dp(ctx, 14))
            setOnClickListener { onAction?.invoke(action) }
        }
        val lp = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, dp(ctx, 64)).apply { leftMargin = dp(ctx, 12) }
        if (state == "ringing") {
            sub.text = "Incoming call · Car-Auto"
            root.addView(btn("Decline", Color.rgb(0xd9, 0x30, 0x25), "decline"), lp)
            root.addView(btn("Answer", Color.rgb(0x1e, 0x8e, 0x3e), "answer"), lp)
        } else {
            val since = c.optLong("since", System.currentTimeMillis())
            val r = object : Runnable {
                override fun run() {
                    val s = ((System.currentTimeMillis() - since) / 1000).coerceAtLeast(0)
                    sub.text = if (state == "dialing") "Calling…" else "On call · %d:%02d".format(s / 60, s % 60)
                    main.postDelayed(this, 1000)
                }
            }
            tick = r
            r.run()
            root.addView(btn("End call", Color.rgb(0xd9, 0x30, 0x25), "end"), lp)
        }
        val type = if (Build.VERSION.SDK_INT >= 26) WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        else @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE
        val params = WindowManager.LayoutParams(
            (ctx.resources.displayMetrics.widthPixels * 0.62f).toInt(),
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            y = dp(ctx, 16)
        }
        runCatching { wm.addView(root, params); view = root }
    }

    fun hide(ctx: Context) {
        tick?.let { main.removeCallbacks(it) }
        tick = null
        val v = view ?: return
        view = null
        runCatching { (ctx.getSystemService(Context.WINDOW_SERVICE) as WindowManager).removeView(v) }
    }
}
