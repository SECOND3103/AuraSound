package com.aurasound.app;

import static org.junit.Assert.assertEquals;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class QueueArtworkTest {
    @Test
    public void resolvesSharedCoversByOriginalIndexEvenWhenAudioIsMissing() throws Exception {
        JSONArray items = new JSONArray()
                .put(new JSONObject().put("artworkData", "first"))
                .put(new JSONObject().put("artworkData", "second"))
                .put(new JSONObject().put("artworkIndex", 0))
                .put(new JSONObject().put("artworkIndex", 1));
        assertEquals("first", MainActivity.queueArtwork(items, 0, items.getJSONObject(0)));
        assertEquals("first", MainActivity.queueArtwork(items, 2, items.getJSONObject(2)));
        assertEquals("second", MainActivity.queueArtwork(items, 3, items.getJSONObject(3)));
    }

    @Test
    public void ignoresInvalidReferencesAndSupportsInlineCovers() throws Exception {
        JSONArray items = new JSONArray().put(JSONObject.NULL).put(new JSONObject())
                .put(new JSONObject().put("artworkData", "later"));
        JSONObject item = items.getJSONObject(1);
        assertEquals("", MainActivity.queueArtwork(items, 1, item));
        item.put("artworkData", "own");
        for (int index : new int[] {-1, 0, 1, 2, 99}) {
            item.put("artworkIndex", index);
            assertEquals("own", MainActivity.queueArtwork(items, 1, item));
        }
    }
}
