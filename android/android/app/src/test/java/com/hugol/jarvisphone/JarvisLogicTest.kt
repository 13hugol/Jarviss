package com.hugol.jarvisphone

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class JarvisLogicTest {
    private val pkg = "com.hugol.jarvisphone"
    private val cls = "com.hugol.jarvisphone.JarvisAccessibilityService"

    @Test
    fun accessibilityServiceMatchesFullAndShortComponentNamesOnly() {
        assertTrue(JarvisLogic.isAccessibilityServiceEnabled("$pkg/$cls", pkg, cls))
        assertTrue(JarvisLogic.isAccessibilityServiceEnabled("other.app/.Svc:$pkg/.JarvisAccessibilityService", pkg, cls))
        assertFalse(JarvisLogic.isAccessibilityServiceEnabled("com.hugol.jarvisphone2/$cls", pkg, cls))
        assertFalse(JarvisLogic.isAccessibilityServiceEnabled("", pkg, cls))
        assertFalse(JarvisLogic.isAccessibilityServiceEnabled(null, pkg, cls))
        assertFalse(JarvisLogic.isAccessibilityServiceEnabled("$pkg/.OtherService", pkg, cls))
    }

    @Test
    fun normalizeCoordClampsAndRejectsNonFinite() {
        assertEquals(0.5f, JarvisLogic.normalizeCoord(null, 500.0)!!, 0.0001f)
        assertEquals(0f, JarvisLogic.normalizeCoord(-50.0, 500.0)!!, 0.0001f)
        assertEquals(1f, JarvisLogic.normalizeCoord(1500.0, 500.0)!!, 0.0001f)
        assertEquals(0.25f, JarvisLogic.normalizeCoord(250.0, 500.0)!!, 0.0001f)
        assertNull(JarvisLogic.normalizeCoord(Double.NaN, 500.0))
        assertNull(JarvisLogic.normalizeCoord(Double.POSITIVE_INFINITY, 500.0))
        assertNull(JarvisLogic.normalizeCoord(Double.NEGATIVE_INFINITY, 500.0))
    }

    @Test
    fun formatNodeLabelRedactsPasswordsAndDeduplicates() {
        assertEquals("[password field]", JarvisLogic.formatNodeLabel("secret123", "Password", true))
        assertEquals("Send", JarvisLogic.formatNodeLabel("Send", "send", false))
        assertEquals("OK Confirm", JarvisLogic.formatNodeLabel(" OK ", " Confirm ", false))
        assertEquals("Search", JarvisLogic.formatNodeLabel(" ", "Search", false))
        assertNull(JarvisLogic.formatNodeLabel(" ", null, false))
    }

    @Test
    fun cleanViewIdLabelExtractsMeaningfulNamesAndDropsNoise() {
        assertEquals("send button", JarvisLogic.cleanViewIdLabel("com.whatsapp:id/send_button"))
        assertEquals("search box", JarvisLogic.cleanViewIdLabel("app:id/searchBox"))
        assertNull(JarvisLogic.cleanViewIdLabel("android:id/content"))
        assertNull(JarvisLogic.cleanViewIdLabel("com.app:id/container"))
        assertNull(JarvisLogic.cleanViewIdLabel("com.app:id/12345"))
        assertNull(JarvisLogic.cleanViewIdLabel(null))
    }

    @Test
    fun matchScoreRanksExactFuzzyHintAndViewIdSmartly() {
        val exact = JarvisLogic.matchScore("Send", "Send", role = "button")
        val partial = JarvisLogic.matchScore("Send", "Send feedback to Google", role = "button")
        val wifiFold = JarvisLogic.matchScore("wifi", "Wi-Fi", role = "toggle")
        val tokens = JarvisLogic.matchScore("settings app", "App Settings", role = "button")
        val byHint = JarvisLogic.matchScore("search", "", hint = "Search chats")
        val byId = JarvisLogic.matchScore("send", "", viewId = "com.whatsapp:id/send_msg")
        val miss = JarvisLogic.matchScore("bluetooth", "Airplane mode")
        val roleHit = JarvisLogic.matchScore("Search", "Search", role = "field", wantedRole = "field")
        val roleMiss = JarvisLogic.matchScore("Search", "Search", role = "text", wantedRole = "field")

        assertTrue(exact > partial)
        assertTrue(wifiFold >= 85)
        assertTrue(tokens >= 40)
        assertTrue(byHint >= 60)
        assertTrue(byId >= 40)
        assertEquals(0, miss)
        assertTrue(roleHit > roleMiss)
    }

    @Test
    fun composeNodeLabelDeduplicatesAndRedactsPasswords() {
        assertEquals("[password field]", JarvisLogic.composeNodeLabel("pw", "Password", "Enter pw", null, null, true))
        assertEquals("Search Search chats", JarvisLogic.composeNodeLabel("Search", "search", "Search chats", null, null, false))
        assertEquals("On", JarvisLogic.composeNodeLabel(null, null, null, "On", null, false))
    }

    @Test
    fun screenSignatureDetectsChanges() {
        val a = JarvisLogic.screenSignature(listOf("Home", "Chats", "Calls"))
        val b = JarvisLogic.screenSignature(listOf("Home", "Chats", "Calls"))
        val c = JarvisLogic.screenSignature(listOf("Home", "Status", "Calls"))
        assertEquals(a, b)
        assertNotEquals(a, c)
    }

    @Test
    fun clampBatteryPercentGuardsBadExtras() {
        assertEquals(-1, JarvisLogic.clampBatteryPercent(-1, 100))
        assertEquals(-1, JarvisLogic.clampBatteryPercent(50, 0))
        assertEquals(75, JarvisLogic.clampBatteryPercent(75, 100))
        assertEquals(50, JarvisLogic.clampBatteryPercent(1, 2))
        assertEquals(100, JarvisLogic.clampBatteryPercent(120, 100))
    }

    @Test
    fun pickNotificationTextPrefersLongerBody() {
        assertEquals("Full expanded message", JarvisLogic.pickNotificationText("Short", "Full expanded message"))
        assertEquals("Regular text", JarvisLogic.pickNotificationText("Regular text", " "))
        assertEquals("", JarvisLogic.pickNotificationText(null, null))
    }

    @Test
    fun resamplePcm16To16kPreservesLengthAndRange() {
        val pcm24k = ByteArray(48 * 2) // 2 ms at 24 kHz -> 32 samples at 16 kHz
        for (i in 0 until 48) {
            val v = (i * 200).toShort()
            pcm24k[i * 2] = (v.toInt() and 0xff).toByte()
            pcm24k[i * 2 + 1] = ((v.toInt() ushr 8) and 0xff).toByte()
        }
        val out = JarvisLogic.resamplePcm16To16kFloats(pcm24k, 0, pcm24k.size, 24_000)
        assertEquals(32, out.size)
        assertEquals(0f, out[0], 0.1f)
        assertTrue(out.last() > 8000f)
        assertEquals(0, JarvisLogic.resamplePcm16To16kFloats(ByteArray(0), 0, 0, 24_000).size)
    }
}
