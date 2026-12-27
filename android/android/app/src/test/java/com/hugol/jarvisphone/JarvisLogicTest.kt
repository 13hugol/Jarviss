package com.hugol.jarvisphone

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
}
