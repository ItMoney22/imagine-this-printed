import { Router, Request, Response } from "express";
import { requireAuth } from "../middleware/supabaseAuth.js";
import { supabase } from "../lib/supabase.js";
import { uploadFile } from "../services/gcs-storage.js";

const router = Router();

// Returns authenticated user and (optionally) a minimal profile object.
// You can later extend to look up a "profiles" table.
router.get("/me", requireAuth, async (req: Request, res: Response) => {
  const user = req.user || null;
  return res.json({ ok: true, user, profile: null });
});

// GET /api/profile/get?userId=xxx
router.get("/get", async (req: Request, res: Response): Promise<any> => {
  try {
    const { userId } = req.query;

    if (!userId || typeof userId !== 'string') {
      return res.status(400).json({ error: 'userId is required' });
    }

    const { data: profile, error } = await supabase
      .from('user_profiles')
      .select('*')
      .eq('id', userId)
      .single();

    if (error || !profile) {
      return res.status(404).json({ error: 'Profile not found' });
    }

    return res.json({ ok: true, profile });
  } catch (error: any) {
    console.error('[user/profile/get] Error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// POST /api/profile/upload-image
// Upload avatar or cover image to Google Cloud Storage
router.post("/upload-image", requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { image, type } = req.body;

    if (!image || !image.startsWith('data:image/')) {
      return res.status(400).json({ error: 'Invalid image data' });
    }

    if (!type || !['avatar', 'cover'].includes(type)) {
      return res.status(400).json({ error: 'Type must be avatar or cover' });
    }

    console.log(`[user/profile/upload-image] Uploading ${type} image for user:`, userId);

    // Extract the base64 string and content type from data URL
    const matches = image.match(/^data:([^;]+);base64,(.+)$/);
    if (!matches) {
      return res.status(400).json({ error: 'Invalid base64 data URL format' });
    }

    const contentType = matches[1];
    const base64String = matches[2];
    const buffer = Buffer.from(base64String, 'base64');

    // Determine file extension from content type
    const extMap: Record<string, string> = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/gif': 'gif',
      'image/webp': 'webp'
    };
    const ext = extMap[contentType] || 'png';

    const timestamp = Date.now();
    const folder = type === 'avatar' ? 'avatars' : 'covers';
    const filename = `${timestamp}.${ext}`;

    console.log(`[user/profile/upload-image] Uploading to GCS folder: ${folder}, filename: ${filename}`);

    // Upload to Google Cloud Storage
    const result = await uploadFile(buffer, {
      userId,
      folder: folder as 'avatars' | 'covers',
      filename,
      contentType
    });

    // Use public URL - avatars don't need signed URLs (they're not sensitive)
    // The bucket is configured for public access
    console.log(`[user/profile/upload-image] ✅ ${type} uploaded to GCS:`, result.gcsPath);

    return res.json({ ok: true, url: result.publicUrl, gcsPath: result.gcsPath });
  } catch (error: any) {
    console.error('[user/profile/upload-image] Error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Merge a save's social links into the stored social_links object. A blank or
// null value removes that key (the customer cleared the box); every key the
// save did not send is kept as stored.
export function mergeSocialLinks(stored: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> =
    stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...(stored as Record<string, unknown>) } : {};
  for (const [k, v] of Object.entries(patch)) {
    const value = typeof v === 'string' ? v.trim() : '';
    if (value) merged[k] = value;
    else delete merged[k];
  }
  return merged;
}

// POST /api/profile/update
router.post("/update", requireAuth, async (req: Request, res: Response): Promise<any> => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    // Accept both snake_case and camelCase field names for flexibility
    const {
      username,
      display_name, displayName,
      bio,
      location,
      website,
      avatar_url, avatarUrl,
      cover_image_url, coverImageUrl,
      social_twitter, socialTwitter,
      social_instagram, socialInstagram,
      social_tiktok, socialTiktok,
      social_linkedin, socialLinkedin,
      show_designs, showDesigns,
      show_reviews, showReviews,
      show_activity, showActivity,
      allow_messages, allowMessages,
      is_public, isPublic,
      // Shipping address fields
      shipping_address_line1, shippingAddressLine1,
      shipping_address_line2, shippingAddressLine2,
      shipping_city, shippingCity,
      shipping_state, shippingState,
      shipping_zip, shippingZip,
      shipping_country, shippingCountry,
      shipping_phone, shippingPhone
    } = req.body;

    console.log('[user/profile/update] Updating profile for user:', userId);
    console.log('[user/profile/update] Received fields:', Object.keys(req.body));

    // Prepare update object - use snake_case for DB, prefer snake_case input but fallback to camelCase
    const updateData: any = {
      updated_at: new Date().toISOString()
    };

    // Basic fields
    if (username !== undefined) updateData.username = username;
    if (display_name !== undefined || displayName !== undefined) {
      updateData.display_name = display_name ?? displayName;
    }
    if (bio !== undefined) updateData.bio = bio;
    if (location !== undefined) updateData.location = location;
    if (website !== undefined) updateData.website = website;

    // Image URLs
    if (avatar_url !== undefined || avatarUrl !== undefined) {
      updateData.avatar_url = avatar_url ?? avatarUrl;
    }
    if (cover_image_url !== undefined || coverImageUrl !== undefined) {
      updateData.cover_image_url = cover_image_url ?? coverImageUrl;
    }

    // Social links live in user_profiles.social_links (jsonb), the one shape the
    // public_profiles view, the public page and the edit form all read (task
    // 0e0a201e). Merge into the stored object so keys this save did not send
    // survive. LinkedIn rides social_links only, no column (task 8e4f8cf8). social_tiktok keeps its column too.
    const socialPatch: Record<string, unknown> = {};
    if (social_twitter !== undefined || socialTwitter !== undefined) {
      socialPatch.twitter = social_twitter ?? socialTwitter;
    }
    if (social_instagram !== undefined || socialInstagram !== undefined) {
      socialPatch.instagram = social_instagram ?? socialInstagram;
    }
    if (social_linkedin !== undefined || socialLinkedin !== undefined) {
      socialPatch.linkedin = social_linkedin ?? socialLinkedin;
    }
    if (social_tiktok !== undefined || socialTiktok !== undefined) {
      updateData.social_tiktok = social_tiktok ?? socialTiktok;
      socialPatch.tiktok = updateData.social_tiktok;
    }
    if (Object.keys(socialPatch).length > 0) {
      const { data: current, error: currentError } = await supabase
        .from('user_profiles')
        .select('social_links')
        .eq('id', userId)
        .single();
      if (currentError) {
        console.error('[user/profile/update] Social links read error:', currentError);
        return res.status(500).json({ error: currentError.message });
      }
      updateData.social_links = mergeSocialLinks(current?.social_links, socialPatch);
    }

    // Privacy settings
    if (show_designs !== undefined || showDesigns !== undefined) {
      updateData.show_designs = show_designs ?? showDesigns;
    }
    if (show_reviews !== undefined || showReviews !== undefined) {
      updateData.show_reviews = show_reviews ?? showReviews;
    }
    if (show_activity !== undefined || showActivity !== undefined) {
      updateData.show_activity = show_activity ?? showActivity;
    }
    if (allow_messages !== undefined || allowMessages !== undefined) {
      updateData.allow_messages = allow_messages ?? allowMessages;
    }
    if (is_public !== undefined || isPublic !== undefined) {
      updateData.is_public = is_public ?? isPublic;
    }

    // Shipping address fields
    if (shipping_address_line1 !== undefined || shippingAddressLine1 !== undefined) {
      updateData.shipping_address_line1 = shipping_address_line1 ?? shippingAddressLine1;
    }
    if (shipping_address_line2 !== undefined || shippingAddressLine2 !== undefined) {
      updateData.shipping_address_line2 = shipping_address_line2 ?? shippingAddressLine2;
    }
    if (shipping_city !== undefined || shippingCity !== undefined) {
      updateData.shipping_city = shipping_city ?? shippingCity;
    }
    if (shipping_state !== undefined || shippingState !== undefined) {
      updateData.shipping_state = shipping_state ?? shippingState;
    }
    if (shipping_zip !== undefined || shippingZip !== undefined) {
      updateData.shipping_zip = shipping_zip ?? shippingZip;
    }
    if (shipping_country !== undefined || shippingCountry !== undefined) {
      updateData.shipping_country = shipping_country ?? shippingCountry;
    }
    if (shipping_phone !== undefined || shippingPhone !== undefined) {
      updateData.shipping_phone = shipping_phone ?? shippingPhone;
    }

    console.log('[user/profile/update] Update data:', updateData);

    // Update user_profiles table
    const { data: updatedProfile, error: profileError } = await supabase
      .from('user_profiles')
      .update(updateData)
      .eq('id', userId)
      .select()
      .single();

    if (profileError) {
      console.error('[user/profile/update] Profile update error:', profileError);
      return res.status(500).json({ error: profileError.message });
    }

    console.log('[user/profile/update] ✅ Profile updated successfully');
    return res.json({ ok: true, message: 'Profile updated successfully', profile: updatedProfile });
  } catch (error: any) {
    console.error('[user/profile/update] Error:', error);
    return res.status(500).json({ error: error.message });
  }
});

export default router;
