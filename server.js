require("dotenv").config();
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const { createClient } = require("@supabase/supabase-js");

const app = express();
const PORT = process.env.PORT || 5000;

// --- SUPABASE INIT ---
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseAnonKey = process.env.SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  console.error("❌ Error: Missing SUPABASE_URL or SUPABASE_ANON_KEY in .env");
  process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseAnonKey);

// --- MIDDLEWARE ---
app.use(cors());
app.use(express.json());

// --- FILE UPLOAD CONFIG (Memory Storage) ---
const storage = multer.memoryStorage();
const upload = multer({
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // Limit to 10MB
});

// --- AUTH HELPER ---
const getUser = async (req) => {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token) return null;
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser(token);
  return user || null;
};

// ==================================================================
// 1. AUTHENTICATION ROUTES
// ==================================================================

// Register
app.post("/api/auth/register", async (req, res) => {
  const { email, password, name } = req.body;
  try {
    // 1. Create Auth User
    const { data: authData, error: authError } = await supabase.auth.signUp({
      email,
      password,
    });
    if (authError) throw authError;

    // 2. Create Public Profile
    if (authData.user) {
      const { error: profileError } = await supabase.from("profiles").insert({
        id: authData.user.id,
        email: email,
        name: name,
        avatar: name.charAt(0).toUpperCase(),
        role: "Student",
      });
      if (profileError) console.error("Profile creation error:", profileError);
    }

    res.status(201).json({ message: "Registration successful" });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Login
app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body;
  try {
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });
    if (error) throw error;
    res.json({ session: data.session, user: data.user });
  } catch (err) {
    res.status(401).json({ message: err.message });
  }
});

// Get Current User Profile
app.get("/api/auth/me", async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ message: "Unauthorized" });

    const { data: profile, error } = await supabase
      .from("profiles")
      .select("*")
      .eq("id", user.id)
      .single();

    if (error) throw error;
    res.json(profile);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Update Profile
app.put("/api/auth/profile", async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ message: "Unauthorized" });

    const { name } = req.body;
    await supabase
      .from("profiles")
      .update({ name, avatar: name.charAt(0).toUpperCase() })
      .eq("id", user.id);

    res.json({ message: "Profile updated" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ==================================================================
// 2. RESOURCE ROUTES
// ==================================================================

// Get All Resources (with Author Info)
app.get("/api/resources", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("resources")
      .select("*, profiles(name, avatar)")
      .order("created_at", { ascending: false });

    if (error) throw error;

    // Flatten author info for easier frontend use
    const formatted = data.map((item) => ({
      ...item,
      author: item.profiles?.name || "Unknown",
      authorAvatar: item.profiles?.avatar || "?",
    }));

    res.json(formatted);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Upload Resource
app.post("/api/resources/upload", upload.single("file"), async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ message: "Unauthorized" });

    const { title, subject, branch, year, type, unit, description } = req.body;
    const file = req.file;

    if (!file) return res.status(400).json({ message: "File is required" });

    // 1. Upload to Storage
    const fileExt = file.originalname.split(".").pop();
    const fileName = `${user.id}/${Date.now()}.${fileExt}`;

    const { error: uploadError } = await supabase.storage
      .from("resource_files")
      .upload(fileName, file.buffer, { contentType: file.mimetype });

    if (uploadError) throw uploadError;

    // 2. Get Public URL
    const { data: urlData } = supabase.storage
      .from("resource_files")
      .getPublicUrl(fileName);

    // 3. Insert Metadata to DB
    const { data: resource, error: dbError } = await supabase
      .from("resources")
      .insert({
        title,
        description,
        subject,
        branch,
        year,
        type,
        unit,
        file_url: urlData.publicUrl,
        author_id: user.id,
        downloads: 0,
      })
      .select()
      .single();

    if (dbError) throw dbError;

    // 4. Award Points
    await supabase.rpc("increment_points", {
      user_id: user.id,
      points_to_add: 10,
    });

    res.status(201).json({ message: "Uploaded!", resource });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: err.message });
  }
});

// Delete Resource
app.delete("/api/resources/:id", async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ message: "Unauthorized" });
    const { id } = req.params;

    // Check Ownership
    const { data: resource } = await supabase
      .from("resources")
      .select("author_id")
      .eq("id", id)
      .single();

    if (!resource || resource.author_id !== user.id) {
      return res.status(403).json({ message: "Forbidden" });
    }

    await supabase.from("resources").delete().eq("id", id);
    res.json({ message: "Deleted" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ==================================================================
// 3. DASHBOARD & INTERACTION ROUTES
// ==================================================================

// Get Dashboard Data (My Uploads & Saved)
app.get("/api/dashboard/data", async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ message: "Unauthorized" });

    // My Uploads
    const { data: uploads } = await supabase
      .from("resources")
      .select("*")
      .eq("author_id", user.id)
      .order("created_at", { ascending: false });

    // Saved Resources (Join with Resource Details)
    const { data: saved } = await supabase
      .from("saved_resources")
      .select("resource_id, resources(*, profiles(name))")
      .eq("user_id", user.id);

    const formattedSaved = saved
      .filter((item) => item.resources) // Filter out deleted notes
      .map((item) => ({
        ...item.resources,
        author: item.resources.profiles?.name || "Unknown",
      }));

    res.json({ uploads: uploads || [], saved: formattedSaved });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Toggle Bookmark
app.post("/api/resources/:id/bookmark", async (req, res) => {
  try {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ message: "Unauthorized" });
    const { id } = req.params;

    const { data: existing } = await supabase
      .from("saved_resources")
      .select("id")
      .eq("user_id", user.id)
      .eq("resource_id", id)
      .single();

    if (existing) {
      await supabase.from("saved_resources").delete().eq("id", existing.id);
      res.json({ status: "removed" });
    } else {
      await supabase
        .from("saved_resources")
        .insert({ user_id: user.id, resource_id: id });
      res.json({ status: "saved" });
    }
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Start Server
app.listen(PORT, () =>
  console.log(`🚀 Server running on http://localhost:${PORT}`)
);
