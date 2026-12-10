package app.carauto.link

import android.bluetooth.BluetoothDevice
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build

/** Starts the link when the phone connects to the chosen car Bluetooth device, and stops it on disconnect. */
class BtReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val target = Prefs.btDevice(context)
        val device: BluetoothDevice? = if (Build.VERSION.SDK_INT >= 33) {
            intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)
        }
        if (device == null) return
        // Not set up yet: any car/audio device that connects might be the car.
        val isCar = if (target != null) device.address == target else runCatching {
            device.bluetoothClass?.majorDeviceClass == android.bluetooth.BluetoothClass.Device.Major.AUDIO_VIDEO
        }.getOrDefault(false)
        if (!isCar) return
        when (intent.action) {
            BluetoothDevice.ACTION_ACL_CONNECTED -> runCatching { LinkService.start(context) }
            BluetoothDevice.ACTION_ACL_DISCONNECTED -> LinkService.stop(context)
        }
    }
}
