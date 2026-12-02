import express from "express";
import cors from "cors"
import { MongoClient, ObjectId } from "mongodb";
import "dotenv/config";
import Stripe from "stripe";
const app = express();

app.use(cors({
  origin: process.env.CLIENT_URL || "http://localhost:3000",
  credentials: true,
}))
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

app.post("/payments/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  const signature = req.headers["stripe-signature"];
  if (!signature || !process.env.STRIPE_WEBHOOK_SECRET) {
    return res.status(400).send({ message: "Stripe webhook signature is missing" });
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (error) {
    return res.status(400).send({ message: "Invalid Stripe webhook signature" });
  }

  try {
    if (event.type === "checkout.session.completed") {
      const checkoutSession = event.data.object;
      const vendorId = checkoutSession.metadata?.userId;

      if (
        checkoutSession.payment_status === "paid" &&
        validObjectId(vendorId)
      ) {
        await users.updateOne(
          { _id: new ObjectId(vendorId) },
          { $set: { premium: true, subscriptionPlan: "premium" } }
        );

        await payments.updateOne(
          { sessionId: checkoutSession.id },
          {
            $setOnInsert: {
              sessionId: checkoutSession.id,
              stripeSessionId: checkoutSession.id,
              stripeSubscriptionId: checkoutSession.subscription || null,
              vendorId,
              userId: vendorId,
              plan: "premium",
              amount: checkoutSession.amount_total ? checkoutSession.amount_total / 100 : 0,
              currency: checkoutSession.currency || "usd",
              status: "completed",
              payment_status: checkoutSession.payment_status,
              createdAt: new Date(),
            },
          },
          { upsert: true }
        );
      }
    }

    if (event.type === "customer.subscription.deleted") {
      const subscription = event.data.object;
      const vendorId = subscription.metadata?.userId;
      if (validObjectId(vendorId)) {
        await users.updateOne(
          { _id: new ObjectId(vendorId) },
          { $set: { premium: false, subscriptionPlan: "free" } }
        );
      }
    }

    return res.send({ received: true });
  } catch (error) {
    console.error("Stripe webhook processing failed:", error);
    return res.status(500).send({ message: "Could not process Stripe webhook" });
  }
});

app.use(express.json())

const port =process.env.PORT || 8000;
const client = new MongoClient(
  `mongodb+srv://${process.env.DB_USER}:${process.env.DB_PASS}@cluster0.7hkgzuk.mongodb.net/`,
);
export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
  }
}
const connectedClient = await connectToMongoDB();
const db = connectedClient.db("weddora")
const users = db.collection("user")
const sessions = db.collection("session");
const services = db.collection("services")
const applications = db.collection("applications")
const payments = db.collection("payments")
function requireRole(role) {
  return (req, res, next) => {
    if ((req.user?.accountType || req.user?.role) !== role) {
      return res.status(403).send({ message: `Only ${role}s can perform this action` })
    }
    next()
  }
}

function validObjectId(value) {
  return typeof value === "string" && ObjectId.isValid(value)
}

async function findServiceById(id) {
  if (!validObjectId(id)) return null
  return services.findOne({ _id: new ObjectId(id) })
}

async function getUserById(id) {
  if (!validObjectId(id)) return null
  return users.findOne({ _id: new ObjectId(id) })
}

async function presentApplication(application) {
  const [customer, service] = await Promise.all([
    getUserById(application.userId),
    findServiceById(application.serviceId),
  ])
  return {
    ...application,
    status: application.status || "pending",
    userName: application.userName || customer?.name || "Customer",
    userEmail: application.userEmail || customer?.email || "",
    service: service ? {
      serviceName: service.serviceName,
      category: service.category,
      location: service.location,
      price: service.price,
      image: service.image || service.images?.[0] || "",
    } : null,
  }
}
const verifyToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).send({ message: "Unauthorized" })
    }

    const token = authHeader.split(" ")[1]
    const session = await sessions.findOne({ token })
    if (!session || !session.expiresAt || new Date(session.expiresAt) <= new Date()) {
      return res.status(401).send({ message: "Unauthorized" })
    }

    if (!validObjectId(String(session.userId))) {
      return res.status(401).send({ message: "Unauthorized" })
    }

    const user = await users.findOne({ _id: new ObjectId(session.userId) })
    if (!user) {
      return res.status(401).send({ message: "Unauthorized" })
    }
    if (user.isBlocked === true || user.banned === true) {
      return res.status(403).send({ message: "This account is blocked" })
    }

    req.user = user
    next()
  } catch (error) {
    return res.status(401).send({ message: "Unauthorized" })
  }
}

app.get("/", (req, res) => {
  res.send("Hello World! weddora");
});

//user related api

app.get("/users", verifyToken, requireRole("admin"), async(req,res)=>{
    const cursor = users.find({})
    const result =await cursor.toArray()
    res.send(result)
})
app.get("/users/:id/premium", verifyToken, requireRole("vendor"), async(req,res)=>{
  if (req.params.id !== String(req.user._id)) {
    return res.status(403).send({ message: "You can only view your own plan" })
  }
  const id = req.params.id;
  const query = {_id: new ObjectId(id)};
  const result = await users.findOne(query,{projection:{premium:1, subscriptionPlan:1}});
  if (!result) return res.status(404).send({ message: "User not found" });
  res.send({
    premium: result.premium === true || result.subscriptionPlan === "premium",
    subscriptionPlan: result.subscriptionPlan || (result.premium ? "premium" : "free"),
  })
});
app.patch("/users/:id/role", verifyToken, requireRole("admin"), async(req,res)=>{
  const id = req.params.id;
  const { role } = req.body || {};
  if (!validObjectId(id)) return res.status(400).send({ message: "Invalid user ID" });
  if (role !== "customer" && role !== "vendor") {
    return res.status(400).send({ message: "Role must be customer or vendor" });
  }
  
  const query = {_id: new ObjectId(id)};
  const updateDoc = {
    $set: {
      role: role,
    },
  };
  const result = await users.updateOne(query, updateDoc);
  res.send(result)
}
);
app.patch("/users/:id/block", verifyToken, requireRole("admin"), async (req, res) => {
  const id = req.params.id;
  const { isBlocked } = req.body || {};

  if (!validObjectId(id)) return res.status(400).send({ message: "Invalid user ID" });
  if (typeof isBlocked !== "boolean") {
    return res.status(400).send({ message: "isBlocked must be true or false" });
  }
  if (id === String(req.user._id)) {
    return res.status(403).send({ message: "You cannot block your own account" });
  }

  const result = await users.updateOne(
    { _id: new ObjectId(id) },
    { $set: { isBlocked, banned: isBlocked } }
  );

  if (result.matchedCount === 0) {
    return res.status(404).send({ message: "User not found" });
  }

  return res.send({ success: true, isBlocked });
});

app.patch("/users/:id/subscription-plan", verifyToken, requireRole("admin"), async (req, res) => {
  const { id } = req.params;
  const { subscriptionPlan } = req.body || {};

  if (!validObjectId(id)) return res.status(400).send({ message: "Invalid user ID" });
  if (subscriptionPlan !== "free" && subscriptionPlan !== "premium") {
    return res.status(400).send({ message: "Plan must be free or premium" });
  }

  const user = await users.findOne({ _id: new ObjectId(id) });
  if (!user) return res.status(404).send({ message: "User not found" });
  if ((user.accountType || user.role) !== "vendor") {
    return res.status(400).send({ message: "Only vendor plans can be changed" });
  }

  await users.updateOne(
    { _id: new ObjectId(id) },
    { $set: { subscriptionPlan, premium: subscriptionPlan === "premium" } }
  );

  return res.send({ success: true, subscriptionPlan, premium: subscriptionPlan === "premium" });
});

app.get("/admin/services", verifyToken, requireRole("admin"), async (req, res) => {
  const result = await services.find({}).sort({ createdAt: -1 }).toArray();
  res.send(result);
});

app.patch("/admin/services/:id/status", verifyToken, requireRole("admin"), async (req, res) => {
  const { id } = req.params;
  const { status } = req.body || {};
  const allowedStatuses = ["pending", "approved", "rejected", "inactive"];

  if (!validObjectId(id)) return res.status(400).send({ message: "Invalid service ID" });
  if (!allowedStatuses.includes(status)) {
    return res.status(400).send({ message: "Choose a valid service status" });
  }

  const result = await services.updateOne(
    { _id: new ObjectId(id) },
    { $set: { status, approvalStatus: status } }
  );

  if (result.matchedCount === 0) {
    return res.status(404).send({ message: "Service not found" });
  }

  return res.send({ success: true, status });
});

app.delete("/admin/services/:id", verifyToken, requireRole("admin"), async (req, res) => {
  const { id } = req.params;
  if (!validObjectId(id)) return res.status(400).send({ message: "Invalid service ID" });

  const result = await services.deleteOne({ _id: new ObjectId(id) });
  if (result.deletedCount === 0) {
    return res.status(404).send({ message: "Service not found" });
  }

  return res.send({ success: true });
});

app.get("/admin/transactions", verifyToken, requireRole("admin"), async (req, res) => {
  const transactions = await payments.find({}).sort({ createdAt: -1 }).toArray();
  const result = await Promise.all(transactions.map(async (transaction) => {
    const vendorId = String(transaction.vendorId || transaction.userId || "");
    const vendor = await getUserById(vendorId);
    const status = transaction.status === "complete" && transaction.payment_status === "paid"
      ? "completed"
      : transaction.status || "pending";

    return {
      _id: transaction._id,
      vendorId,
      vendorName: vendor?.businessName || vendor?.name || transaction.vendorName || "Vendor",
      vendorEmail: vendor?.email || transaction.customer_email || "",
      plan: transaction.plan || "premium",
      amount: transaction.amount,
      currency: transaction.currency,
      status,
      createdAt: transaction.createdAt || null,
    };
  }));

  res.send(result);
});
//services  related apis
app.get("/services", async (req, res) => {
  try {
    const { search, category, location } = req.query;

    const filter = {};

    if (search) {
      filter.serviceName = {
        $regex: search.trim(),
        $options: "i",
      };
    }

    if (category) {
      filter.category = category;
    }

    if (location) {
      filter.location = {
        $regex: location.trim(),
        $options: "i",
      };
    }
    const result = await services.find(filter).toArray();

    res.send(result);
  } catch (error) {
    res.status(500).send({ message: "Something went wrong" });
  }
});
// service detail api
app.get("/services/count", verifyToken, requireRole("vendor"), async (req, res) => {
  if (req.query.vendorId !== String(req.user._id)) {
    return res.status(403).send({ message: "You can only count your own services" });
  }

  const count = await services.countDocuments({ vendorId: String(req.user._id) });
  res.send({ count });
});
app.get("/services/vendor/:id", verifyToken, requireRole("vendor"), async (req, res) => {
  if (req.params.id !== String(req.user._id)) {
    return res.status(403).send({ message: "You can only view your own services" });
  }

  const result = await services.find({ vendorId: String(req.user._id) }).toArray();
  res.send(result);
});
app.get("/services/:id",verifyToken,async(req,res)=>{
  const id = req.params.id;
  if (!validObjectId(id)) return res.status(400).send({ message: "Invalid service ID" });
  const query = {_id: new ObjectId(id)};
  const result = await services.findOne(query);
  if (!result) return res.status(404).send({ message: "Service not found" });
  const vendor = await getUserById(String(result.vendorId || ""));
  const vendorPremium = vendor?.premium === true || vendor?.subscriptionPlan === "premium";
  res.send({ ...result, vendorPremium })
})
app.post("/services",verifyToken,requireRole("vendor"),async(req,res)=>{
    const service = {
      ...req.body,
      status: "pending",
      approvalStatus: "pending",
      vendorId: String(req.user._id),
      vendorEmail: req.user.email,
      vendorName: req.user.name,
    }
    const result  = await services.insertOne(service)
    res.send(result)
})
app.delete("/services/:id",verifyToken,requireRole("vendor"),async(req,res)=>{
  const id = req.params.id;
  if (!validObjectId(id)) return res.status(400).send({ message: "Invalid service ID" });
  const query = {_id: new ObjectId(id), vendorId: String(req.user._id)};
  const service = await services.findOne(query);
  if (!service) return res.status(404).send({ message: "Service not found" });
  const result = await services.deleteOne(query);
  res.send(result)
})


// applications related apis
app.post("/applications", verifyToken, requireRole("customer"), async (req, res) => {
  try {
    const { serviceId, eventDate, eventLocation, message } = req.body || {}
    if (!validObjectId(serviceId)) {
      return res.status(400).send({ message: "A valid serviceId is required" })
    }
    if (typeof eventDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) {
      return res.status(400).send({ message: "A valid eventDate is required" })
    }
    if (!eventLocation || typeof eventLocation !== "string" || !eventLocation.trim()) {
      return res.status(400).send({ message: "An event location is required" })
    }

    const service = await findServiceById(serviceId)
    if (!service) return res.status(404).send({ message: "Service not found" })
    const serviceStatus = String(service.status || service.approvalStatus || "").toLowerCase()
    if ((serviceStatus && serviceStatus !== "approved" && serviceStatus !== "active") || service.isActive === false || service.isAvailable === false) {
      return res.status(409).send({ message: "This service is not available for booking" })
    }

    const vendorId = String(service.vendorId || "")
    if (!vendorId) return res.status(409).send({ message: "This service has no vendor" })
    if (vendorId === String(req.user._id)) {
      return res.status(403).send({ message: "You cannot book your own service" })
    }

    const duplicate = await applications.findOne({
      userId: String(req.user._id),
      serviceId,
      eventDate,
      status: { $in: ["pending", "accepted", null] },
    })
    if (duplicate) {
      return res.status(409).send({ message: "You already have an active request for this service and date" })
    }

    const vendor = await getUserById(vendorId)
    const application = {
      serviceId,
      vendorId,
      vendorName: vendor?.businessName || vendor?.name || "Vendor",
      serviceName: service.serviceName,
      userId: String(req.user._id),
      userName: req.user.name || "Customer",
      userEmail: req.user.email || "",
      eventDate,
      eventLocation: eventLocation.trim(),
      message: typeof message === "string" ? message.trim() : "",
      status: "pending",
      createdAt: new Date(),
    }

    const result = await applications.insertOne(application)
    return res.status(201).send({ ...application, _id: result.insertedId })
  } catch (error) {
    console.error("Error creating booking request:", error)
    return res.status(500).send({ message: "Failed to create booking request" })
  }
})

app.get("/applications/user/:id", verifyToken, requireRole("customer"), async (req, res) => {
  try {
    if (req.params.id !== String(req.user._id)) {
      return res.status(403).send({ message: "You can only view your own bookings" })
    }
    const result = await applications.find({ userId: String(req.user._id) }).sort({ createdAt: -1 }).toArray()
    const presented = await Promise.all(result.map(presentApplication))
    return res.status(200).send(presented)
  } catch (error) {
    console.error("Error fetching customer applications:", error)
    return res.status(500).send({ message: "Failed to fetch bookings" })
  }
})

app.get("/applications/vendor/:id", verifyToken, requireRole("vendor"), async (req, res) => {
  try {
    const vendorId = String(req.user._id)
    if (req.params.id !== vendorId) {
      return res.status(403).send({ message: "You can only view requests for your own services" })
    }

    const result = await applications.find({ vendorId }).sort({ createdAt: -1 }).toArray()
    const ownedRequests = []
    for (const application of result) {
      const service = await findServiceById(application.serviceId)
      // Verify the application still points to a service this vendor owns.
      if (service && String(service.vendorId) === vendorId) {
        ownedRequests.push(await presentApplication(application))
      }
    }
    return res.status(200).send(ownedRequests)
  } catch (error) {
    console.error("Error fetching vendor applications:", error)
    return res.status(500).send({ message: "Failed to fetch booking requests" })
  }
})

app.patch("/applications/:id/status", verifyToken, requireRole("vendor"), async (req, res) => {
  try {
    const { id } = req.params
    const { status } = req.body || {}
    const vendorId = String(req.user._id)
    if (!validObjectId(id)) return res.status(400).send({ message: "Invalid booking request ID" })
    if (status !== "accepted" && status !== "rejected") {
      return res.status(400).send({ message: "Status must be accepted or rejected" })
    }

    const filter = { _id: new ObjectId(id), vendorId }
    const application = await applications.findOne(filter)
    if (!application) return res.status(404).send({ message: "Booking request not found for your services" })

    const service = await findServiceById(application.serviceId)
    if (!service || String(service.vendorId) !== vendorId) {
      return res.status(404).send({ message: "Booking request not found for your services" })
    }
    if (application.status && application.status !== "pending") {
      return res.status(409).send({ message: "This booking request has already been processed" })
    }

    const update = await applications.updateOne(
      { ...filter, status: { $in: ["pending", null] } },
      { $set: { status, updatedAt: new Date() } }
    )
    if (update.modifiedCount !== 1) {
      return res.status(409).send({ message: "This booking request has already been processed" })
    }

    const updated = await applications.findOne(filter)
    return res.status(200).send(await presentApplication(updated))
  } catch (error) {
    console.error("Error processing vendor booking request:", error)
    return res.status(500).send({ message: "Failed to update booking request" })
  }
})

app.patch("/applications/:id/cancel", verifyToken, requireRole("customer"), async (req, res) => {
  try {
    const { id } = req.params
    const customerId = String(req.user._id)
    if (!validObjectId(id)) return res.status(400).send({ message: "Invalid booking request ID" })

    const filter = { _id: new ObjectId(id), userId: customerId }
    const application = await applications.findOne(filter)
    if (!application) {
      return res.status(404).send({ message: "Booking request not found" })
    }
    if (application.status && application.status !== "pending") {
      return res.status(409).send({ message: "Only pending requests can be cancelled" })
    }

    const update = await applications.updateOne(
      { ...filter, status: { $in: ["pending", null] } },
      { $set: { status: "cancelled", updatedAt: new Date() } }
    )
    if (update.modifiedCount !== 1) {
      return res.status(409).send({ message: "Only pending requests can be cancelled" })
    }

    const updated = await applications.findOne(filter)
    return res.status(200).send(await presentApplication(updated))
  } catch (error) {
    console.error("Error cancelling customer booking:", error)
    return res.status(500).send({ message: "Failed to cancel booking request" })
  }
})
// payment related apis

app.post("/payments/checkout-verify", verifyToken, requireRole("vendor"), async (req, res) => {
  try {
    const { sessionId } = req.body;

    if (!sessionId) {
      return res.send({
        success: false,
        message: "sessionId is required",
      });
    }

    const checkoutSession = await stripe.checkout.sessions.retrieve(sessionId);
    if (checkoutSession.metadata?.userId !== String(req.user._id)) {
      return res.status(403).send({ success: false, message: "This payment belongs to another vendor" });
    }
    return res.send({
      success: checkoutSession.status === "complete" && checkoutSession.payment_status === "paid",
      message: "Plan activation is handled by Stripe webhook confirmation",
    });
  } catch (error) {
    console.error("Payment verification error:", error);

    return res.status(500).send({
      success: false,
      message: "Internal server error",
    });
  }
});


app.listen(port, () => {
  console.log(`Example app listening on port ${port}`);
});
