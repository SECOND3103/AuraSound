package com.aurasound.app;

import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.media.AudioDeviceInfo;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.session.CommandButton;
import androidx.media3.session.DefaultMediaNotificationProvider;
import androidx.media3.session.MediaNotification;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaSessionService;
import com.google.common.collect.ImmutableList;
import com.google.common.util.concurrent.Futures;
import com.google.common.util.concurrent.ListenableFuture;

public final class AuraSoundPlaybackService extends MediaSessionService {
    private static final String ACTION_NOTIFICATION_DISMISSED = "com.aurasound.app.ACTION_MEDIA_NOTIFICATION_DISMISSED";
    private static final int MEDIA_REQUEST_CODE = 3006;
    private static volatile AuraSoundPlaybackService activeInstance;
    private MediaSession mediaSession;
    private final Handler persistenceHandler = new Handler(Looper.getMainLooper());
    private final Runnable persistenceTask = new Runnable() {
        @Override
        public void run() {
            AuraSoundPlaybackService.this.persistPlaybackState();
            if (AuraSoundPlaybackService.this.player != null && AuraSoundPlaybackService.this.player.isPlaying()) {
                AuraSoundPlaybackService.this.persistenceHandler.postDelayed(this, 750L);
            }
        }
    };
    private ExoPlayer player;
    private AudioDeviceInfo preferredOutput;
    private static final long SLEEP_AT_TRACK_END = -1L;
    private final NotificationState notifications = new NotificationState();
    private boolean pausedByEndTimer;
    private volatile long sleepDeadline;
    private final Runnable sleepTask = () -> {
        sleepDeadline = 0L;
        if (player != null) player.pause();
    };

    static long getSleepDeadline() {
        AuraSoundPlaybackService service = activeInstance;
        return service == null ? 0L : service.sleepDeadline;
    }

    static void setSleepDeadline(long deadline) {
        AuraSoundPlaybackService service = activeInstance;
        if (service == null) return;
        service.persistenceHandler.removeCallbacks(service.sleepTask);
        service.sleepDeadline = deadline;
        service.player.setPauseAtEndOfMediaItems(deadline == SLEEP_AT_TRACK_END);
        if (deadline > 0L) {
            service.persistenceHandler.postDelayed(service.sleepTask, Math.max(0L, deadline - System.currentTimeMillis()));
        }
    }

    static AudioDeviceInfo preferredOutput() {
        return activeInstance == null ? null : activeInstance.preferredOutput;
    }

    static boolean preferOutput(AudioDeviceInfo device) {
        AuraSoundPlaybackService service = activeInstance;
        if (service == null || service.player == null) return false;
        service.player.setPreferredAudioDevice(device);
        service.preferredOutput = device;
        return true;
    }
    private Player.Listener playerListener;

    @Override
    public void onCreate() {
        super.onCreate();
        activeInstance = this;
        setMediaNotificationProvider(new AuraSoundMediaNotificationProvider(this));
        setShowNotificationForIdlePlayer(SHOW_NOTIFICATION_FOR_IDLE_PLAYER_NEVER);
        this.player = new ExoPlayer.Builder(this).setAudioAttributes(new AudioAttributes.Builder().setUsage(1).setContentType(2).build(), true).setHandleAudioBecomingNoisy(true).setMaxSeekToPreviousPositionMs(0L).build();
        this.player.setVolume(Math.max(0.0f, Math.min(1.0f, getSharedPreferences("aurasound_playback", 0).getFloat("volume", 0.15f))));
        Player.Listener listener = new Player.Listener() {
            @Override
            public void onPlayWhenReadyChanged(boolean ready, int reason) {
                if (ready) {
                    pausedByEndTimer = false;
                    if (notifications.onPlay()) triggerNotificationUpdate();
                } else if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM && sleepDeadline == SLEEP_AT_TRACK_END) {
                    finishEndTimer();
                }
            }

            @Override
            public void onIsPlayingChanged(boolean z) {
                AuraSoundPlaybackService.this.persistPlaybackState();
                AuraSoundPlaybackService.this.sendPlaybackState();
                AuraSoundPlaybackService.this.persistenceHandler.removeCallbacks(AuraSoundPlaybackService.this.persistenceTask);
                if (z) {
                    AuraSoundPlaybackService.this.persistenceHandler.postDelayed(AuraSoundPlaybackService.this.persistenceTask, 750L);
                }
            }

            @Override
            public void onPlaybackStateChanged(int state) {
                if (state == Player.STATE_IDLE && player.getPlayerError() == null && notifications.enabled()) {
                    dismissNotificationAndStop();
                } else {
                    persistPlaybackState();
                }
                sendPlaybackState();
                if (state != Player.STATE_ENDED || player.hasNextMediaItem()) return;
                if (sleepDeadline == SLEEP_AT_TRACK_END) finishEndTimer();
                if (pausedByEndTimer) return;
                MainActivity.sendMediaAction("ended", AuraSoundPlaybackService.this.player.getCurrentMediaItem() == null ? null : AuraSoundPlaybackService.this.player.getCurrentMediaItem().mediaId);
            }

            @Override
            public void onMediaItemTransition(MediaItem mediaItem, int i) {
                AuraSoundPlaybackService.this.persistPlaybackState();
                if (mediaItem != null) {
                    if (i == 1 || i == 2) {
                        MainActivity.sendMediaAction("nativeTransition", mediaItem.mediaId, player.getCurrentMediaItemIndex());
                    }
                }
                AuraSoundPlaybackService.this.sendPlaybackState();
            }

            @Override
            public void onTimelineChanged(androidx.media3.common.Timeline timeline, int reason) {
                AuraSoundPlaybackService.this.sendPlaybackState();
            }

            @Override
            public void onPositionDiscontinuity(Player.PositionInfo positionInfo, Player.PositionInfo positionInfo2, int i) {
                AuraSoundPlaybackService.this.persistPlaybackState();
                AuraSoundPlaybackService.this.sendPlaybackState();
            }

            @Override
            public void onPlayerError(PlaybackException playbackException) {
                MainActivity.sendMediaAction("error", AuraSoundPlaybackService.this.player.getCurrentMediaItem() == null ? null : AuraSoundPlaybackService.this.player.getCurrentMediaItem().mediaId);
                AuraSoundPlaybackService.this.sendPlaybackState();
            }
        };
        this.playerListener = listener;
        this.player.addListener(listener);
        this.mediaSession = new MediaSession.Builder(this, this.player).setSessionActivity(PendingIntent.getActivity(this, MEDIA_REQUEST_CODE, new Intent(this, (Class<?>) MainActivity.class).setFlags(603979776), 201326592)).setCallback((MediaSession.Callback) new AuraSoundMediaSessionCallback()).build();
    }

    private void finishEndTimer() {
        pausedByEndTimer = true;
        player.pause();
        setSleepDeadline(0);
        MainActivity.sendMediaAction("sleepTimerEnded", null);
    }

    @Override
    public ListenableFuture<Void> onUpdateNotificationAsync(MediaSession session, boolean startInForegroundRequired) {
        if (!notifications.enabled()) return Futures.immediateVoidFuture();
        return super.onUpdateNotificationAsync(session, startInForegroundRequired);
    }

    public void persistPlaybackState() {
        MediaItem currentMediaItem;
        ExoPlayer exoPlayer = this.player;
        if (exoPlayer == null || (currentMediaItem = exoPlayer.getCurrentMediaItem()) == null || currentMediaItem.mediaId == null || currentMediaItem.mediaId.isEmpty()) {
            return;
        }
        long positionMs = Math.max(0L, exoPlayer.getCurrentPosition());
        SharedPreferences preferences = getSharedPreferences("aurasound_playback", 0);
        if (currentMediaItem.mediaId.equals(preferences.getString("trackId", ""))
                && positionMs == preferences.getLong("positionMs", -1L)) {
            return;
        }
        preferences.edit().putString("trackId", currentMediaItem.mediaId).putLong("positionMs", positionMs).apply();
    }

    public void sendPlaybackState() {
        ExoPlayer exoPlayer = this.player;
        if (exoPlayer == null) {
            return;
        }
        long duration = exoPlayer.getDuration();
        long j = (duration == C.TIME_UNSET || duration < 0) ? 0L : duration;
        MediaItem currentMediaItem = this.player.getCurrentMediaItem();
        MainActivity.sendPlaybackState(this.player.isPlaying(), Math.max(0L, this.player.getCurrentPosition()), j, 1f, currentMediaItem == null ? "" : currentMediaItem.mediaId);
    }

    static final class NotificationState {
        private boolean enabled;
        private long generation;

        boolean onPlay() {
            if (enabled) return false;
            enabled = true;
            return true;
        }

        boolean enabled() {
            return enabled;
        }

        void dismiss() {
            enabled = false;
            generation++;
        }

        long generation() {
            return generation;
        }

        boolean accepts(long request) {
            return enabled && generation == request;
        }
    }

    private final class AuraSoundMediaNotificationProvider implements MediaNotification.Provider {
        private final DefaultMediaNotificationProvider delegate;
        private final PendingIntent dismissIntent;

        AuraSoundMediaNotificationProvider(Context context) {
            delegate = new DefaultMediaNotificationProvider.Builder(context).build();
            delegate.setSmallIcon(R.drawable.ic_stat_aurasound);
            Intent dismiss = new Intent(context, NotificationDismissReceiver.class).setAction(ACTION_NOTIFICATION_DISMISSED);
            dismissIntent = PendingIntent.getBroadcast(context, MEDIA_REQUEST_CODE, dismiss,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        }

        private MediaNotification withDismissAction(MediaNotification media) {
            media.notification.deleteIntent = dismissIntent;
            return media;
        }

        @Override
        public MediaNotification createNotification(MediaSession session, ImmutableList<CommandButton> buttons,
                MediaNotification.ActionFactory actions, MediaNotification.Provider.Callback callback) {
            long request = notifications.generation();
            return withDismissAction(delegate.createNotification(session, buttons, actions, updated -> {
                if (notifications.accepts(request)) callback.onNotificationChanged(withDismissAction(updated));
            }));
        }

        @Override
        public MediaNotification.Provider.NotificationChannelInfo getNotificationChannelInfo() {
            return this.delegate.getNotificationChannelInfo();
        }

        @Override
        public boolean handleCustomCommand(MediaSession mediaSession, String str, Bundle bundle) {
            return this.delegate.handleCustomCommand(mediaSession, str, bundle);
        }
    }

    private void dismissNotificationAndStop() {
        notifications.dismiss();
        ExoPlayer exoPlayer = this.player;
        if (exoPlayer != null) {
            exoPlayer.pause();
            persistPlaybackState();
        }
        persistenceHandler.removeCallbacks(persistenceTask);
        stopForeground(STOP_FOREGROUND_REMOVE);
        getSystemService(NotificationManager.class).cancel(DefaultMediaNotificationProvider.DEFAULT_NOTIFICATION_ID);
        stopSelf();
    }

    public static final class NotificationDismissReceiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (AuraSoundPlaybackService.ACTION_NOTIFICATION_DISMISSED.equals(intent.getAction())) {
                AuraSoundPlaybackService auraSoundPlaybackService = AuraSoundPlaybackService.activeInstance;
                if (auraSoundPlaybackService != null) {
                    auraSoundPlaybackService.dismissNotificationAndStop();
                } else {
                    context.stopService(new Intent(context, (Class<?>) AuraSoundPlaybackService.class));
                }
            }
        }
    }

    private static final class AuraSoundMediaSessionCallback implements MediaSession.Callback {
        private AuraSoundMediaSessionCallback() {
        }

        @Override
        public ListenableFuture<MediaSession.ConnectionResult> onConnectAsync(MediaSession mediaSession, MediaSession.ControllerInfo controllerInfo) {
            Player.Commands.Builder commands = MediaSession.ConnectionResult.DEFAULT_PLAYER_COMMANDS.buildUpon()
                    .remove(Player.COMMAND_SET_SPEED_AND_PITCH);
            if (mediaSession.isMediaNotificationController(controllerInfo)) {
                return Futures.immediateFuture(new MediaSession.ConnectionResult.AcceptedResultBuilder(mediaSession, controllerInfo).setAvailablePlayerCommands(commands.remove(7).remove(9).build()).setMediaButtonPreferences(ImmutableList.of(new CommandButton.Builder(CommandButton.ICON_PREVIOUS).setPlayerCommand(6).setDisplayName("Previous").build(), new CommandButton.Builder(CommandButton.ICON_NEXT).setPlayerCommand(8).setDisplayName("Next").build())).build());
            }
            return Futures.immediateFuture(new MediaSession.ConnectionResult.AcceptedResultBuilder(mediaSession, controllerInfo).setAvailablePlayerCommands(commands.build()).build());
        }
    }

    @Override
    public MediaSession onGetSession(MediaSession.ControllerInfo controllerInfo) {
        return this.mediaSession;
    }

    @Override
    public void onTaskRemoved(Intent intent) {
        persistPlaybackState();
        ExoPlayer exoPlayer = this.player;
        if (exoPlayer != null) {
            exoPlayer.pause();
        }
        stopSelf();
    }

    @Override
    public void onDestroy() {
        notifications.dismiss();
        persistenceHandler.removeCallbacks(sleepTask);
        this.persistenceHandler.removeCallbacks(this.persistenceTask);
        if (activeInstance == this) {
            activeInstance = null;
        }
        persistPlaybackState();
        ExoPlayer exoPlayer = this.player;
        if (exoPlayer != null) {
            exoPlayer.removeListener(this.playerListener);
        }
        MediaSession mediaSession = this.mediaSession;
        if (mediaSession != null) {
            mediaSession.release();
            this.mediaSession = null;
        }
        ExoPlayer exoPlayer2 = this.player;
        if (exoPlayer2 != null) {
            exoPlayer2.release();
            this.player = null;
        }
        this.playerListener = null;
        super.onDestroy();
    }
}
