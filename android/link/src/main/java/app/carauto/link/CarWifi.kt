package app.carauto.link

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiNetworkSpecifier
import android.os.Build
import org.json.JSONObject

/**
 * Joins the car stereo's Wi-Fi hotspot, like wireless Android Auto: the stereo
 * sends its hotspot name and password over the Bluetooth link, and this joins
 * it just for Car-Auto. The phone keeps using mobile data for its internet.
 * Android asks once ("Connect to device?"); after that it connects by itself.
 */
object CarWifi {
    @Volatile var network: Network? = null
        private set
    private var callback: ConnectivityManager.NetworkCallback? = null
    private var ssid: String? = null

    private fun event(state: String, extra: String = "") =
        JSONObject().put("type", "carWifi").put("state", state).put("ssid", ssid ?: "").put("message", extra)

    fun join(ctx: Context, wantedSsid: String, pass: String, onEvent: (JSONObject) -> Unit) {
        if (Build.VERSION.SDK_INT < 29) { onEvent(event("unsupported", "Needs Android 10 or newer")); return }
        if (wantedSsid.isBlank()) return
        if (ssid == wantedSsid && (network != null || callback != null)) {
            if (network != null) onEvent(event("connected"))
            return
        }
        leave(ctx)
        val cm = ctx.getSystemService(ConnectivityManager::class.java)
        val spec = WifiNetworkSpecifier.Builder().setSsid(wantedSsid).apply {
            if (pass.length >= 8) setWpa2Passphrase(pass)
        }.build()
        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .setNetworkSpecifier(spec)
            .build()
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(n: Network) {
                network = n
                // Car-Auto's own connections (the link to the stereo) go over the
                // car's Wi-Fi; the rest of the phone stays on mobile data.
                runCatching { cm.bindProcessToNetwork(n) }
                onEvent(event("connected"))
            }

            override fun onUnavailable() {
                if (callback === this) { callback = null; network = null }
                onEvent(event("failed", "Car Wi-Fi not found or not allowed"))
            }

            override fun onLost(n: Network) {
                if (network == n) {
                    network = null
                    runCatching { cm.bindProcessToNetwork(null) }
                    onEvent(event("lost"))
                }
            }
        }
        callback = cb
        ssid = wantedSsid
        onEvent(event("joining"))
        runCatching { cm.requestNetwork(request, cb, 30000) }.onFailure {
            callback = null
            onEvent(event("failed", it.message ?: "error"))
        }
    }

    fun leave(ctx: Context) {
        val cm = ctx.getSystemService(ConnectivityManager::class.java)
        callback?.let { runCatching { cm.unregisterNetworkCallback(it) } }
        callback = null
        if (network != null) runCatching { cm.bindProcessToNetwork(null) }
        network = null
        ssid = null
    }
}
