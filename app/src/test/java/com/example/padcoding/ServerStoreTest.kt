package com.example.padcoding

import org.junit.Assert.assertEquals
import org.junit.Test

/** Which hosts may be reached over plain http (this device, the home network, Tailscale). */
class ServerStoreTest {
    private fun check(expected: Boolean, vararg hosts: String) {
        for (h in hosts) assertEquals("host $h", expected, ServerStore.isPrivateHost(h))
    }

    @Test fun privateAddresses() = check(
        true, "127.0.0.1", "localhost", "10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.0.10", "169.254.1.1",
        "100.64.0.5", "100.127.1.1", "::1", "[fd7a:115c:a1e0::1]", "fe80::1", "::ffff:192.168.0.5", "::ffff:c0a8:5",
        "0:0:0:0:0:ffff:192.168.0.5", "::ffff:127.0.0.1", "192.168.0.5.", "[::1]", "pc.tailnet.ts.net.", "pc.local.", "localhost.", "0:0:0:0:0:0:0:1", "0::1", "fd7a:115c:a1e0::", "fe80::", "mypc", "printer.local", "pc.lan", "pc.tailnet.ts.net",
    )

    @Test fun publicAddresses() = check(
        false, "8.8.8.8", "172.32.0.1", "100.128.0.1", "100.63.0.1", "300.1.1.1", "010.0.0.1", "134744072", "0x08080808",
        "pad.example.com", "2001:db8::1", "fd::1", "::ffff:8.8.8.8", "::ffff:999.1.1.1", ".local.", ".lan", ".ts.net", "ai.", "mypc.", "8.8.8.8.", "134744072.", "0x08080808.", ".", "pad.example.com.", "fe80::1.", "localhost..", "pc.local..", "::ffff:010.0.0.1", "::ffff:808:808", "0:0:0:0:0:ffff:8.8.8.8", "1:2:3:4:5:6:7:8:9", ":::1", "::", "0:0:0:0:0:0:0:0", "fe80::1%wlan0", "fe80::a1.2.3.4", "::ffff:c0.168.0.5", "::2", "fe80:1:2", "fe80::1::2", "fd:evil", "::ffff:192.168.0.5.1", "1::ffff:c0a8:5", "evil.com.local.attacker.com", "",
    )
}
