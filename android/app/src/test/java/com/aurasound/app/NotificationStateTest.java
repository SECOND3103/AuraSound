package com.aurasound.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class NotificationStateTest {
    private final AuraSoundPlaybackService.NotificationState notifications =
            new AuraSoundPlaybackService.NotificationState();

    @Test
    public void updatesRequirePlaybackAfterLaunchAndAfterDismissal() {
        assertFalse(notifications.enabled());
        assertTrue(notifications.onPlay());
        assertTrue(notifications.enabled());
        assertFalse(notifications.onPlay());
        notifications.dismiss();
        assertFalse(notifications.enabled());
        assertTrue(notifications.onPlay());
        assertTrue(notifications.enabled());
    }

    @Test
    public void lateArtworkCannotRepublishADismissedNotification() {
        notifications.onPlay();
        long request = notifications.generation();
        assertTrue(notifications.accepts(request));
        notifications.dismiss();
        assertFalse(notifications.accepts(request));
        notifications.onPlay();
        assertFalse(notifications.accepts(request));
        assertTrue(notifications.accepts(notifications.generation()));
    }
}
