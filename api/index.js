export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).send('Method Not Allowed');
  }

  try {
    // Twilio sends form-encoded data
    const body = req.body || {};
    console.log('Incoming Twilio webhook:', JSON.stringify(body, null, 2));

    const from = body.From || 'unknown';
    const mediaUrl = body.MediaUrl0;
    const numMedia = parseInt(body.NumMedia || '0', 10);

    if (numMedia === 0 || !mediaUrl) {
      console.log('No media attached');
      return res.status(200).send('<Response></Response>');
    }

    // Download the image from Twilio (requires auth)
    const accountSid = process.env.TWILIO_ACCOUNT_SID;
    const authToken = process.env.TWILIO_AUTH_TOKEN;

    const imageResponse = await fetch(mediaUrl, {
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64'),
      },
    });

    if (!imageResponse.ok) {
      throw new Error(`Failed to download image: ${imageResponse.status}`);
    }

    const imageBuffer = await imageResponse.arrayBuffer();
    const base64Image = Buffer.from(imageBuffer).toString('base64');
    const contentType = imageResponse.headers.get('content-type') || 'image/jpeg';

    console.log(`Downloaded image from ${from}, size: ${imageBuffer.byteLength} bytes`);

    // TODO: Send base64Image to a vision model (OpenAI, Grok, etc.)
    // For now, just log that we got it
    const extractedData = {
      from,
      mediaUrl,
      note: 'Image received successfully. Add vision extraction next.',
      timestamp: new Date().toISOString(),
    };

    console.log('Extracted data:', extractedData);

    // TODO: Email the results here (e.g. with nodemailer or Resend)

    // Always respond 200 to Twilio quickly
    res.status(200).send('<Response></Response>');
  } catch (error) {
    console.error('Error processing webhook:', error);
    res.status(500).send('Error');
  }
}
